import { strict as assert } from 'assert';
import bs58 from 'bs58';
import dayjs from 'dayjs';
import Decimal from 'decimal.js';
import {
  bond,
  currentApy,
  epochLength,
  getBlockTimestamp,
  getLatestDistributionBlock,
  getStakes,
  targetCapacity as getTargetCapacity,
  type MulticallResult,
  preloadWorkerIds,
  registeredWorkersCount,
  storagePerWorkerInGb,
} from './chain';
import {
  type ClickhouseClient,
  historicalLiveness,
  livenessFactor,
} from './clickhouseClient';
import { config } from './config';
import {
  budgetFactor,
  type FixedBudgetRule,
  fixedBudgetRule,
  isFixedBudgetActive,
} from './fixedBudget';
import { logger } from './logger';
import type { Rewards } from './reward';
import {
  bigIntToDecimal,
  decimalSum,
  decimalToBigInt,
  formatSqd,
  keysToFixed,
  sum,
} from './utils';
import { Worker } from './worker';

Decimal.set({ precision: 28 });

const YEAR = 365 * 24 * 60 * 60;

export type RuleSummary =
  | { name: 'soft_cap' }
  | {
      name: 'fixed_budget';
      budgetFactor: string;
      operatorTargetApr: string;
      delegatorTargetApr: string;
      /** Wei. */
      budgetPerYear: string;
      /** The rule pays each commitment with toBlock at or above this L1 block. */
      firstToBlock: number;
    };

export class Workers {
  private workers: Record<string, Worker> = {};
  private bond = new Decimal(0);
  private nextDistributionStartBlockNumber = 0n;
  /** Set when this window is paid under the fixed-budget rule. */
  private fixedBudget: FixedBudgetRule | undefined;

  baseApr = new Decimal(0);
  stakeFactor = new Decimal(0);
  rAPR = new Decimal(0);
  budgetFactor = new Decimal(1);
  commitmentTxHash = '';
  commitmentError = '';

  constructor(private clickhouseClient: ClickhouseClient) {}

  public add(peerId: string) {
    if (this.workers[peerId]) {
      return this.workers[peerId];
    }
    this.workers[peerId] = new Worker(peerId);
    return this.workers[peerId];
  }

  public map<T>(fn: (worker: Worker, index: number) => T) {
    return Object.values(this.workers).map(fn);
  }

  public forEach(fn: (worker: Worker, index: number) => void) {
    Object.values(this.workers).forEach(fn);
  }

  filterBatch(batchNumber: number, totalBatches: number) {
    assert(totalBatches <= 64); // consider using multiple bytes if more batches are needed
    const newWorkers = Object.values(this.workers).filter((w) => {
      const arr = bs58.decode(w.peerId);
      const group = arr[arr.length - 1] % totalBatches;

      return batchNumber === group;
    });

    this.workers = Object.fromEntries(newWorkers.map((w) => [w.peerId, w]));

    return this;
  }

  public count() {
    return Object.keys(this.workers).length;
  }

  public selectRule(windowStartBlock: number, rule = fixedBudgetRule()) {
    this.fixedBudget = isFixedBudgetActive(rule, windowStartBlock)
      ? rule
      : undefined;
  }

  public get rewardRule() {
    return this.fixedBudget ? 'fixed_budget' : 'soft_cap';
  }

  /** The rule of this window, for clients that show the expected APR. */
  public ruleSummary(): RuleSummary {
    const rule = this.fixedBudget;

    if (!rule) {
      return { name: 'soft_cap' };
    }

    const windowBlocks = config.rewardEpochLength * config.totalBatches;

    return {
      name: 'fixed_budget',
      budgetFactor: this.budgetFactor.toFixed(),
      operatorTargetApr: rule.operatorApr.toFixed(),
      delegatorTargetApr: rule.delegatorApr.toFixed(),
      budgetPerYear: rule.budgetPerYear.toFixed(0),
      firstToBlock: rule.fromBlock + windowBlocks,
    };
  }

  public async getNextDistributionStartBlockNumber() {
    const latestDistributionBlock = await getLatestDistributionBlock();
    this.nextDistributionStartBlockNumber = latestDistributionBlock + 1n;
  }

  public async fetchCurrentBond() {
    const bondRaw = await bond(this.nextDistributionStartBlockNumber);
    this.bond = new Decimal(bondRaw.toString());

    this.forEach((worker) => {
      worker.bond = this.bond;
    });
    return this.bond;
  }

  public async clearUnknownWorkers() {
    const workerIds = await preloadWorkerIds(
      Object.keys(this.workers),
      this.nextDistributionStartBlockNumber,
    );
    for (const workersKey in this.workers) {
      if (workerIds[workersKey] === 0n) {
        delete this.workers[workersKey];
      } else {
        this.workers[workersKey].setContractId(workerIds[workersKey]);
      }
    }
    return this.workers;
  }

  public async getStakes() {
    const [capedStakes, totalStakes] = await getStakes(
      this,
      this.nextDistributionStartBlockNumber,
    );
    this.parseMulticallResult(
      'stake',
      this.mapMulticallResult(capedStakes, bigIntToDecimal),
    );
    this.parseMulticallResult(
      'totalStake',
      this.mapMulticallResult(totalStakes, bigIntToDecimal),
    );

    // The fixed-budget rule has no delegation cap: every delegated SQD earns.
    if (this.fixedBudget) {
      this.forEach((worker) => {
        worker.stake = worker.totalStake;
      });
    }
  }

  public getT() {
    const totalBytesSent = this.totalBytesSent();
    const totalChunksRead = this.totalChunksRead();
    this.map((worker) => worker.calculateT(totalBytesSent, totalChunksRead));
  }

  public getDTrraffic() {
    // Under the fixed budget, traffic is compared with the bond only, so a
    // large delegation does not lower the worker's traffic factor.
    if (this.fixedBudget) {
      const totalBond = this.totalBond();
      this.map((worker) => worker.calculateDTraffic(totalBond, worker.bond));
      return;
    }

    const totalSupply_ = this.totalSupply();
    this.map((worker) => worker.calculateDTraffic(totalSupply_));
  }

  public async getLiveness() {
    const networkStats = await livenessFactor(this.clickhouseClient);
    this.map((worker) => worker.calculateLiveness(networkStats[worker.peerId]));
  }

  public async getDTenure(epochStartBlockNumber: number) {
    const epochLengthInBlocks = await epochLength();
    const tenureStart =
      epochStartBlockNumber - epochLengthInBlocks * config.tenureEpochCount;
    const epochStartBlocks = [...new Array(config.tenureEpochCount + 1)].map(
      (_, i) => tenureStart + i * epochLengthInBlocks,
    );
    const epochStartTimestamps = await Promise.all(
      epochStartBlocks.map(getBlockTimestamp),
    );
    const _historicalLiveness = await historicalLiveness(
      this.clickhouseClient,
      epochStartTimestamps,
    );
    this.forEach((worker) => {
      worker.calculateDTenure(_historicalLiveness[worker.peerId] ?? []);
    });
  }

  public async calculateRewards() {
    const duration = this.duration();

    if (this.fixedBudget) {
      this.calculateFixedBudgetRewards(this.fixedBudget, duration);
      return;
    }

    const baseApr = await currentApy(this.nextDistributionStartBlockNumber);
    this.baseApr = bigIntToDecimal(baseApr);

    this.stakeFactor = this.calculateStakeFactor();

    this.rAPR = this.baseApr;

    const rMax = this.rAPR.mul(duration).div(YEAR).div(10_000);
    this.map((worker) => worker.getRewards(rMax));
  }

  private calculateFixedBudgetRewards(rule: FixedBudgetRule, duration: number) {
    this.budgetFactor = budgetFactor(
      rule,
      this.totalBond(),
      this.totalStakeSum(),
    );

    const operatorApr = rule.operatorApr.mul(this.budgetFactor);
    const delegatorApr = rule.delegatorApr.mul(this.budgetFactor);
    const windowShare = new Decimal(duration).div(YEAR);

    // Reported in basis points, like the on-chain APR of the soft-cap rule.
    this.baseApr = operatorApr.mul(10_000);
    this.stakeFactor = new Decimal(1);
    this.rAPR = this.baseApr;

    this.map((worker) =>
      worker.getFixedBudgetRewards(
        operatorApr.mul(windowShare),
        delegatorApr.mul(windowShare),
      ),
    );
  }

  public noteSuccessfulCommit(txHash: string) {
    this.commitmentTxHash = txHash;
  }

  public noteFailedCommit(error: Error) {
    this.commitmentError = error.toString();
  }

  public async printLogs({
    walletAddress,
    index,
  }: {
    walletAddress: string;
    index: number;
  }) {
    const target_capacity = await getTargetCapacity(
      this.nextDistributionStartBlockNumber,
    );
    const active_workers_count = await registeredWorkersCount();
    const storagePerWorker = await storagePerWorkerInGb(
      this.nextDistributionStartBlockNumber,
    );
    const current_capacity = active_workers_count * storagePerWorker;

    const stakeSum = decimalSum(this.map(({ stake }) => stake));

    const duration = dayjs(this.clickhouseClient.to).diff(
      dayjs(this.clickhouseClient.from),
      'second',
    );

    const total_reward = decimalSum(
      this.map((w) => w.workerReward.add(w.stakerReward)),
    );

    const address = walletAddress.toLowerCase();
    const botId = process.env.BOT_NAME || `bot-${index}`;
    const isCommitSuccess = !this.commitmentError;

    console.log(
      JSON.stringify({
        time: new Date(),
        epoch_start: this.clickhouseClient.from,
        epoch_end: this.clickhouseClient.to,
        type: 'rewards_report',
        bot_id: botId,
        bot_wallet: address,
        is_commit_success: isCommitSuccess,
        commit_tx_hash: this.commitmentTxHash ?? '',
        commit_error_message: this.commitmentError ?? '',
        target_capacity,
        current_capacity,
        active_workers_count,
        base_apr: this.baseApr.toFixed(),
        stake_factor: this.stakeFactor.toFixed(),
        r_apr: this.rAPR.toFixed(),
        reward_rule: this.rewardRule,
        budget_factor: this.budgetFactor.toFixed(),
        total_reward: total_reward.toFixed(),
        total_chunks_read: this.totalChunksRead(),
        total_bytes_sent: this.totalBytesSent(),
        total_requests: sum(this.map((w) => w.totalRequests)),
        valid_requests: sum(this.map((w) => w.requestsProcessed)),
      }),
    );

    // If commit is not successful, don't print worker report
    if (!isCommitSuccess) {
      return;
    }

    this.map((worker) =>
      console.log(
        JSON.stringify({
          time: new Date(),
          type: 'worker_report',
          bot_id: botId,
          bot_wallet: address,
          worker_id: worker.peerId,
          t_i: worker.trafficWeight.toFixed(),
          s_i: worker.stakeWeight(stakeSum).toFixed(),
          r_i: worker.actualYield.toFixed(),
          ...worker.apr(duration, YEAR),
          worker_reward: worker.workerReward.toFixed(0),
          staker_reward: worker.stakerReward.toFixed(0),
          stake: worker.stake.toFixed(),
          bytes_sent: worker.bytesSent,
          chunks_read: worker.chunksRead,
          requests: worker.totalRequests,
          valid_requests: worker.requestsProcessed,
        }),
      ),
    );
  }

  private parseMulticallResult<
    TKey extends keyof Worker,
    TValue extends Worker[TKey],
  >(key: TKey, multicallResult: MulticallResult<TValue>[]) {
    this.forEach((worker, i) => {
      worker[key] = multicallResult[i].result!;
    });
  }

  private mapMulticallResult<S, T>(
    multicallResult: MulticallResult<S>[],
    mapper: (v: S) => T,
  ): MulticallResult<T>[] {
    return multicallResult.map(({ status, error, result }) =>
      status === 'success'
        ? { status, error, result: mapper(result) }
        : { status, error, result },
    );
  }

  private totalBytesSent() {
    return sum(this.map(({ bytesSent }) => bytesSent));
  }

  private totalChunksRead() {
    return sum(this.map(({ chunksRead }) => chunksRead));
  }

  private totalSupply() {
    return this.bond.mul(this.count()).add(this.totalStakeSum());
  }

  private totalBond() {
    return decimalSum(this.map(({ bond }) => bond));
  }

  private totalStakeSum() {
    return decimalSum(this.map(({ stake }) => stake));
  }

  private duration() {
    return dayjs(this.clickhouseClient.to).diff(
      dayjs(this.clickhouseClient.from),
      'second',
    );
  }

  private async rUnlocked() {
    const duration = this.duration();

    if (this.fixedBudget) {
      return this.fixedBudget.budgetPerYear.mul(duration).div(YEAR);
    }

    return this.baseApr
      .mul(this.totalSupply())
      .mul(duration)
      .div(YEAR)
      .div(10_000);
  }

  private calculateStakeFactor() {
    return new Decimal(1);
  }

  public async logStats() {
    const stats = Object.fromEntries(
      this.map((worker) => [
        worker.peerId,
        keysToFixed({
          t: worker.trafficWeight.mul(100),
          dTraffic: worker.dTraffic.mul(100),
          livenessFactor: (worker.networkStats?.livenessFactor ?? 0) * 100,
          dLiveness: worker.livenessCoefficient.mul(100),
          dTenure: worker.dTenure.mul(100),
          workerReward: formatSqd(worker.workerReward),
          stakerReward: formatSqd(worker.stakerReward),
        }),
      ]),
    );
    const totalUnlocked = await this.rUnlocked();
    const totalReward = decimalSum(
      this.map(({ workerReward, stakerReward }) =>
        workerReward.add(stakerReward),
      ),
    );
    logger.table(stats);
    logger.log('Max unlocked:', formatSqd(totalUnlocked));
    logger.log('Total reward:', formatSqd(totalReward));
    this.logPercentageUnlocked(totalReward, totalUnlocked);
  }

  private logPercentageUnlocked(totalReward: Decimal, totalUnlocked: Decimal) {
    if (!totalUnlocked) logger.log('Percentage unlocked 0 %');
    else
      logger.log(
        'Percentage of max unlocked',
        totalReward.mul(10000).div(totalUnlocked).div(100).toFixed(2),
        '%',
      );
  }

  public async rewards(): Promise<Rewards> {
    return Object.fromEntries(
      await Promise.all(
        this.map(
          async (worker) =>
            [
              worker.peerId,
              {
                workerReward: decimalToBigInt(worker.workerReward),
                stakerReward: decimalToBigInt(worker.stakerReward),
                computationUnitsUsed:
                  worker.requestsProcessed * config.requestPrice,
                id: await worker.getId(),
              },
            ] as const,
        ),
      ),
    );
  }
}
