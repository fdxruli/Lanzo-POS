import { describe, expect, it } from 'vitest';
import { estimateRewardLine, LOYALTY_FRONTEND_ENABLED } from '../rewardEstimate';

describe('reward estimate (never an authority)', () => {
  it('is disabled by default', () => expect(LOYALTY_FRONTEND_ENABLED).toBe(false));
  it.each([
    ['85.01', 0, '0'], ['85.00', 1, '100'], ['75.01', 1, '100'],
    ['75.00', 2, '200'], ['60.01', 2, '200'], ['60.00', 3, '300'],
    ['100.00', 0, '0'], ['101.00', 0, '0']
  ])('applies exact margin thresholds for cost %s', (totalCost, ratePercent, rewardCents) => {
    expect(estimateRewardLine({ netAmount: '100.00', totalCost, costVerified: true, productEligible: true }))
      .toEqual({ ratePercent, rewardCents });
  });
  it('fails closed when provenance, product classification or exact decimal is absent', () => {
    for (const line of [
      { netAmount: '100', totalCost: '0', productEligible: true },
      { netAmount: '100', totalCost: '0', costVerified: true },
      { netAmount: '100.001', totalCost: '1', costVerified: true, productEligible: true },
      { netAmount: 100, totalCost: '1', costVerified: true, productEligible: true },
      { netAmount: '1e2', totalCost: '1', costVerified: true, productEligible: true }
    ]) expect(estimateRewardLine(line)).toEqual({ ratePercent: 0, rewardCents: '0' });
  });
  it('uses discounted net revenue and truncates fractional cents', () => {
    expect(estimateRewardLine({ netAmount: '19.99', totalCost: '10.00', costVerified: true, productEligible: true }))
      .toEqual({ ratePercent: 3, rewardCents: '59' });
    expect(estimateRewardLine({ netAmount: '11.00', totalCost: '10.00', costVerified: true, productEligible: true }))
      .toEqual({ ratePercent: 0, rewardCents: '0' });
  });
  it('does not lose cents at large safe decimal values', () => {
    expect(estimateRewardLine({ netAmount: '9007199254740993.01', totalCost: '1.00', costVerified: true, productEligible: true }).rewardCents)
      .toBe('27021597764222979');
  });
});
