import { type Address, createPublicClient, getContract, http } from 'viem';
import { arbitrum, arbitrumSepolia, mainnet, sepolia } from 'viem/chains';
import rewardsDistributionAbi from '../../contracts/artifacts/DistributedRewardDistribution.sol/DistributedRewardsDistribution.json' with {
  type: 'json',
};
import networkControllerAbi from '../../contracts/artifacts/NetworkController.sol/NetworkController.json' with {
  type: 'json',
};
import rewardCalculationAbi from '../../contracts/artifacts/RewardCalculation.sol/RewardCalculation.json' with {
  type: 'json',
};
import capAbi from '../../contracts/artifacts/SoftCap.sol/SoftCap.json' with {
  type: 'json',
};
import SQDAbi from '../../contracts/artifacts/SQD.sol/SQD.json' with {
  type: 'json',
};
import stakingAbi from '../../contracts/artifacts/Staking.sol/Staking.json' with {
  type: 'json',
};
import workerRegistrationAbi from '../../contracts/artifacts/WorkerRegistration.sol/WorkerRegistration.json' with {
  type: 'json',
};
import ArbitrumDeployments from '../../contracts/deployments/42161.json' with {
  type: 'json',
};
import SepoliaDeployments from '../../contracts/deployments/421614.json' with {
  type: 'json',
};

function env<T>(
  name: string,
  defaultValue?: T,
): string | T extends undefined ? string : T {
  if (defaultValue === undefined && process.env[name] === undefined) {
    throw new Error(`Missing environment variable ${name}`);
  }
  return process.env[name] ?? (defaultValue as any);
}

export const config = {
  logScanMaxRange: Number(env('LOG_SCAN_MAX_RANGE', 2000)), // Max range for get logs for RPC not to shit
  targetCapacityGB: BigInt(env('TARGET_CAPACITY_GB', 30_000n)),
  workerOfflineThreshold: Number(env('WORKER_OFFLINE_THRESHOLD_SECONDS', 65)),
  dTrafficAlpha: Number(env('D_TRAFFIC_ALPHA', 0.1)),
  requestPrice: Number(env('REQUEST_PRICE', 1n)),
  tenureEpochCount: Number(env('TENURE_EPOCH_COUNT', 10)),
  workTimeout: Number(env('WORK_TIMEOUT_SECONDS', 300)) * 1000,
  rewardsCacheTtl: Number(env('REWARDS_CACHE_TTL_SECONDS', 1800)) * 1000,
  rewardEpochLength: Number(env('REWARD_EPOCH_LENGTH_BLOCKS', 7000)),
  epochConfirmationBlocks: Number(env('EPOCH_CONFIRMATION_BLOCKS', 150)),
  maxEpochsPerCommit: Number(env('MAX_EPOCHS_PER_COMMIT', 1)),
  // A commit pays one batch of workers for the last totalBatches epochs.
  totalBatches: 4,
  skipSignatureValidation:
    env<string>('SKIP_SIGNATURE_VALIDATION', 'false') === 'true',
  fixedBudget: {
    // Unset keeps the soft-cap rule. All distributors must use the same values.
    fromBlock: process.env.FIXED_BUDGET_FROM_BLOCK,
    budgetSqdPerMonth: env('FIXED_BUDGET_SQD_PER_MONTH', '3000000'),
    operatorApr: env('OPERATOR_TARGET_APR', '0.20'),
    delegatorApr: env('DELEGATOR_TARGET_APR', '0.05'),
  },
  clickhouse: {
    username: env('CLICKHOUSE_USERNAME', 'sqd_read'),
    password: env('CLICKHOUSE_PASSWORD'),
    url: env('CLICKHOUSE_URL', 'https://clickhouse.subsquid.io/'),
    logsTableName: env('CLICKHOUSE_LOGS_TABLE', 'testnet.worker_query_logs'),
    pingsTableName: env('CLICKHOUSE_PINGS_TABLE', 'testnet.worker_pings_v2'),
  },
  fordefi: {
    accessToken: env('FORDEFI_ACCESS_TOKEN'),
    vaultId: env('FORDEFI_VAULT_ID'),
    secretPath: env('FORDEFI_SECRET_KEY', './private.pem'),
    txGasPrice: env('FORDEFI_TX_GAS_PRICE', '100000000'),
  },
  network: {
    gasLimit: BigInt(env('GAS_LIMIT', 10_000_000n)),
    networkName: env<'sepolia' | 'mainnet' | 'testnet'>(
      'NETWORK_NAME',
      'sepolia',
    ),
    l2RpcUrl: env<string | undefined>('L2_RPC_URL'),
    l1RpcUrl: env<string | undefined>('L1_RPC_URL'),
  },
};

function isTestnet() {
  return (
    config.network.networkName === 'testnet' ||
    config.network.networkName === 'sepolia'
  );
}

export type ContractName = keyof typeof abis;

const deployments = isTestnet() ? SepoliaDeployments : ArbitrumDeployments;

export const addresses = {
  workerRegistration: deployments.WorkerRegistration,
  SQD: deployments.SQD,
  rewardCalculation: deployments.RewardCalculation,
  rewardsDistribution: deployments.DistributedRewardsDistribution,
  staking: deployments.Staking,
  capedStaking: deployments.SoftCap,
  networkController: deployments.NetworkController,
} as { [key in ContractName]: Address };

const l1Chain = isTestnet() ? sepolia : mainnet;

const l2Chain = isTestnet() ? arbitrumSepolia : arbitrum;

export const abis = {
  workerRegistration: workerRegistrationAbi,
  SQD: SQDAbi,
  rewardCalculation: rewardCalculationAbi,
  rewardsDistribution: rewardsDistributionAbi,
  staking: stakingAbi,
  capedStaking: capAbi,
  networkController: networkControllerAbi,
};

export const publicClient = createPublicClient({
  chain: l2Chain,
  transport: http(config.network.l2RpcUrl),
  cacheTime: 120_000,
  batch: {
    multicall: {
      batchSize: 2 ** 16,
    },
  },
});
export const l1Client = createPublicClient({
  chain: l1Chain,
  transport: http(config.network.l1RpcUrl),
  batch: {
    multicall: true,
  },
});

export function contract<T extends ContractName>(name: T) {
  return getContract({
    address: addresses[name],
    abi: abis[name].abi,
    publicClient,
  });
}

export const contracts = {
  workerRegistration: contract('workerRegistration'),
  SQD: contract('SQD'),
  rewardCalculation: contract('rewardCalculation'),
  rewardsDistribution: contract('rewardsDistribution'),
  staking: contract('staking'),
  capedStaking: contract('capedStaking'),
  networkController: contract('networkController'),
};
