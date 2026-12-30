// @vitest-environment jsdom
import { render, screen, cleanup } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import LoyaltyWalletTender from './LoyaltyWalletTender';
import { getLoyaltyCustomerSummary } from '../../services/salesCloud/loyaltyWalletRepository';

vi.mock('../../services/auth/useActorRuntimeSnapshot', () => ({ useActorRuntimeSnapshot: () => ({}) }));
vi.mock('../../services/auth/actorRuntimeController', () => ({
  actorRuntimeController: { capture: () => ({ assertCurrent: vi.fn() }) }
}));
vi.mock('../../services/salesCloud/loyaltyWalletRepository', () => ({ getLoyaltyCustomerSummary: vi.fn() }));
afterEach(cleanup);

it.each([
  ['closed', false, /El programa está cerrado; no se puede canjear/],
  ['draft', false, /en borrador/],
  ['suspended', true, /deshabilitado por la política/],
  ['active', true, /deshabilitado por la política/]
])('fallback for %s without eligibility message', async (status, available, message) => {
  getLoyaltyCustomerSummary.mockResolvedValueOnce({ success: true, program_status: status, available });
  render(<LoyaltyWalletTender onSummaryChange={vi.fn()} />);
  expect(await screen.findByText(message)).toBeTruthy();
});

it('preserves mixed payment guidance on lookup failure', async () => {
  getLoyaltyCustomerSummary.mockRejectedValueOnce(new Error());
  render(<LoyaltyWalletTender onSummaryChange={vi.fn()} />);
  expect(await screen.findByText(/El pago mixto sigue disponible/)).toBeTruthy();
});
