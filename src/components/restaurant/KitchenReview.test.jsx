// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
const load = vi.hoisted(() => vi.fn());
vi.mock('../../services/restaurant/localKitchenService', () => ({ getKitchenOrdersForReview: load }));
import KitchenReview from './KitchenReview';
afterEach(() => { cleanup(); vi.resetAllMocks(); });
describe('protected review surface', () => {
  it('shows uncertain orders without operational actions', async () => {
    load.mockResolvedValue([{ id: 'a', tableData: 'Mesa A', fulfillmentStatus: 'pending', items: [{ name: 'Sopa', quantity: 1 }] }]);
    render(<KitchenReview />);
    fireEvent.click(screen.getByRole('button', { name: 'Comandas por verificar' }));
    await screen.findByText(/Mesa A/);
    expect(screen.getByText(/requieren verificar su origen/)).toBeTruthy();
    expect(screen.getByText(/Sopa/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /listo|cancelar|enviar|reclasificar/i })).toBeNull();
  });
  it('does not show a late response after context remount', async () => {
    let resolve;
    load.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const view = render(<KitchenReview key="a" />);
    fireEvent.click(screen.getByRole('button', { name: 'Comandas por verificar' }));
    view.rerender(<KitchenReview key="b" />);
    resolve([{ id: 'old', tableData: 'Mesa anterior', fulfillmentStatus: 'pending' }]);
    await waitFor(() => expect(screen.queryByText(/Mesa anterior/)).toBeNull());
  });
});
