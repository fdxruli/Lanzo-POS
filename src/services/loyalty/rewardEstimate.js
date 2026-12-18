import Big from 'big.js';

// This estimate is deliberately unreachable from checkout. It is not financial
// authority and must not be used to issue or redeem rewards.
export const LOYALTY_FRONTEND_ENABLED = false;

const amount = (value) => {
  if (typeof value !== 'string' || !/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(value)) return null;
  try { return new Big(value); } catch { return null; }
};

/**
 * Preview one line from already attributed, exact decimal snapshots.
 * An explicit server-attested classification and cost provenance are required.
 * Rounds each line down to cents so an estimate never overstates a reward.
 */
export function estimateRewardLine({ netAmount, totalCost, costVerified, productEligible } = {}) {
  if (costVerified !== true || productEligible !== true) return { rewardCents: '0', ratePercent: 0 };
  const net = amount(netAmount);
  const cost = amount(totalCost);
  if (!net || !cost || net.lte(0) || cost.gte(net)) return { rewardCents: '0', ratePercent: 0 };
  const margin = net.minus(cost);
  const ratePercent = margin.times(100).gte(net.times(40)) ? 3
    : margin.times(100).gte(net.times(25)) ? 2
      : margin.times(100).gte(net.times(15)) ? 1 : 0;
  return {
    rewardCents: net.times(ratePercent).round(0, Big.roundDown).toFixed(0),
    ratePercent
  };
}
