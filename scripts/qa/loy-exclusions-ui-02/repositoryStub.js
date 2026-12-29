const policy = {
  reference_reward_rate_percent: 2,
  margin_tiers: [
    { minimum_margin_percent: 15, reward_rate_percent: 1 },
    { minimum_margin_percent: 25, reward_rate_percent: 2 },
    { minimum_margin_percent: 40, reward_rate_percent: 3 }
  ],
  expiry_days: 180,
  minimum_available_balance: 10,
  maximum_redemption_percent: 20,
  monthly_budget: 250,
  maximum_reward_per_sale: 500,
  issuance_enabled: false,
  redemption_enabled: false,
  excluded_product_ids: ['legacy-archived-id', 'legacy-pending-local'],
  excluded_category_ids: [],
  excluded_laboratory_ids: ['legacy-lab-alias']
};
let currentPolicy = structuredClone(policy);
let currentVersion = 1;
const programStatus = () => new URLSearchParams(globalThis.location.search).get('closed') === '1' ? 'closed' : 'draft';
const qaState = { saves: [], transitions: [] };
globalThis.__loyExclusionsQa = qaState;

export async function getLoyaltyProgramPolicy() {
  return {
    success: true,
    program_status: programStatus(),
    policy_version: currentVersion,
    account_count: 0,
    spendable_balance_total: 0,
    deficit_balance_total: 0,
    monthly_budget_used: 0,
    monthly_budget_limit: currentPolicy.monthly_budget,
    policy: structuredClone(currentPolicy)
  };
}

export async function getLoyaltyFin01Compatibility() {
  return { effective: true, activeProtocol: 2, capabilityAdvertised: true, endpointsAvailable: true };
}

export async function saveLoyaltyProgramPolicy({ expectedVersion, policy: nextPolicy }) {
  if (expectedVersion !== currentVersion) {
    throw Object.assign(new Error('LOYALTY_POLICY_VERSION_CONFLICT'), { code: 'P0001', message: 'LOYALTY_POLICY_VERSION_CONFLICT' });
  }
  currentPolicy = structuredClone(nextPolicy);
  currentVersion += 1;
  qaState.saves.push({ expectedVersion, policy: structuredClone(currentPolicy), savedVersion: currentVersion });
  return { success: true, program_status: 'draft', policy_version: currentVersion, policy: structuredClone(currentPolicy) };
}

export async function transitionLoyaltyProgram({ transition }) {
  qaState.transitions.push(transition);
  return { success: true, program_status: transition === 'suspend' ? 'suspended' : 'active', policy_version: currentVersion };
}
