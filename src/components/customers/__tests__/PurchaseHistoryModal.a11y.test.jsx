// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { StrictMode, useState } from 'react';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';

const io = vi.hoisted(() => ({ local: vi.fn().mockResolvedValue([]) }));
vi.mock('../../../services/customerMessaging', () => import('../../../services/customerMessaging/normalizers'));
vi.mock('../../../services/database', () => ({ queryByIndex: io.local, STORES: { SALES: 'sales' } }));
vi.mock('../../../services/customerCredit/customerCreditRepository', () => ({ customerCreditRepository: { getCustomerCreditSummary: vi.fn().mockResolvedValue({}) } }));
vi.mock('../../../services/auth/useActorRuntimeSnapshot', () => ({ useActorRuntimeSnapshot: () => ({ status: 'granted' }) }));
vi.mock('../../../services/auth/actorRuntimeController', () => ({ actorRuntimeController: { capture: () => ({ assertCurrent() {} }) } }));
vi.mock('../../../store/useAppStore', () => ({ useAppStore: (select) => select({}) }));
import PurchaseHistoryModal from '../PurchaseHistoryModal';

afterEach(() => { cleanup(); vi.clearAllMocks(); });
const customer = { id: 'one', name: 'Ana', debt: 0 };

function Harness({ cloud = false, load }) {
  const [open, setOpen] = useState(false);
  return <><button onClick={() => setOpen(true)}>Abrir</button><button>Fondo</button><PurchaseHistoryModal show={open} customer={customer} isCloudCredit={cloud} load={load} onClose={() => setOpen(false)} /></>;
}

it('confines focus in Local, handles empty results, filters, Escape and repeated openings', async () => {
  const user = userEvent.setup();
  render(<StrictMode><Harness /></StrictMode>);
  await user.tab();
  await user.keyboard('{Enter}');
  const dialog = screen.getByRole('dialog', { name: 'Historial del Cliente' });
  const close = within(dialog).getByRole('button', { name: 'Cerrar' });
  expect(close).toHaveFocus();
  expect(await within(dialog).findByText(/No se encontraron movimientos/)).toBeInTheDocument();
  await user.tab({ shift: true });
  expect(within(dialog).getByRole('button', { name: 'Pagados' })).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(screen.getByRole('button', { name: 'Pagados' })).toHaveAttribute('aria-pressed', 'true');
  await user.tab();
  expect(close).toHaveFocus();
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Abrir' }));
  expect(screen.getByRole('button', { name: 'Cerrar' })).toHaveFocus();
  await user.click(screen.getByRole('button', { name: 'Cerrar' }));
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
});

it('toggles a Local sale with Enter, Space and click while retaining focus', async () => {
  io.local.mockResolvedValueOnce([{ id: 'sale1', total: 20, items: [{ id: 'i', name: 'Producto', quantity: 1, price: 20 }], paymentMethod: 'cash', timestamp: '2026-01-01' }]);
  const user = userEvent.setup();
  render(<Harness />);
  await user.click(screen.getByRole('button', { name: 'Abrir' }));
  const row = await screen.findByRole('button', { name: /sale1|ale1/ });
  row.focus();
  await user.keyboard('{Enter}');
  expect(row).toHaveAttribute('aria-expanded', 'true');
  expect(document.getElementById(row.getAttribute('aria-controls'))).toHaveTextContent('Producto');
  await user.keyboard(' ');
  expect(row).toHaveAttribute('aria-expanded', 'false');
  expect(row).toHaveFocus();
  await user.click(row);
  expect(row).toHaveAttribute('aria-expanded', 'true');
});

it('keeps focus in the Cloud dialog through load failure, retry and replacement, and ignores late completion after close', async () => {
  let resolve;
  const load = vi.fn().mockRejectedValueOnce(new Error('offline')).mockImplementation(() => new Promise((done) => { resolve = done; }));
  const user = userEvent.setup();
  render(<Harness cloud load={load} />);
  await user.click(screen.getByRole('button', { name: 'Abrir' }));
  expect(screen.getByRole('button', { name: 'Cerrar' })).toHaveFocus();
  const retry = await screen.findByRole('button', { name: 'Reintentar' });
  await user.click(retry);
  await screen.findByRole('status');
  expect(screen.getByRole('button', { name: 'Cerrar' })).toHaveFocus();
  await act(async () => resolve({ default: ({ titleId, onClose }) => <div><h2 id={titleId}>Historial del Cliente</h2><button className="purchase-history-close-button" onClick={onClose}>Cerrar</button><button>Disponible</button></div> }));
  expect(screen.getByRole('dialog', { name: 'Historial del Cliente' })).toContainElement(document.activeElement);
  await user.click(screen.getByRole('button', { name: 'Cerrar' }));
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
});

it('skips hidden and disabled controls and does not recover focus after closing a pending load', async () => {
  let resolve;
  const load = vi.fn(() => new Promise((done) => { resolve = done; }));
  const user = userEvent.setup();
  render(<Harness cloud load={load} />);
  await user.click(screen.getByRole('button', { name: 'Abrir' }));
  await act(async () => resolve({ default: ({ titleId, onClose }) => <div><h2 id={titleId}>Historial del Cliente</h2><button className="purchase-history-close-button" onClick={onClose}>Cerrar</button><button disabled>Deshabilitado</button><span hidden><button>Oculto</button></span><button>Disponible</button></div> }));
  await user.tab({ shift: true });
  expect(screen.getByRole('button', { name: 'Disponible' })).toHaveFocus();
  await user.tab();
  expect(screen.getByRole('button', { name: 'Cerrar' })).toHaveFocus();
  await user.keyboard('{Escape}');
  await user.click(screen.getByRole('button', { name: 'Abrir' }));
  // A fresh loader begins a new pending request on reopening.
  await user.click(screen.getByRole('button', { name: 'Cerrar' }));
  screen.getByRole('button', { name: 'Fondo' }).focus();
  await act(async () => resolve({ default: () => <div>Respuesta tardía</div> }));
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Fondo' })).toHaveFocus();
});
