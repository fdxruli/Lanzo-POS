import { describe, expect, it, vi } from 'vitest';
import { sendReceiptWhatsApp } from '../receiptWhatsApp';
import { buildImageReceiptModel } from '../../customerMessaging/imageRenderer';

describe('sale receipt image preparation', () => {
  it('prepares a normalized payload without opening text or depending on phone', async () => {
    const textOpener = vi.fn();
    const result = await sendReceiptWhatsApp({
      sale: {
        id: 'sale-1',
        folio: 'V-001',
        timestamp: '2026-09-18T12:30:00.000Z',
        total: '250.00',
        paymentMethod: 'efectivo',
        customerName: 'Cliente sin telefono'
      },
      items: [{ id: 'p-1', name: 'Producto', quantity: 1, total: '250.00' }],
      paymentData: { sendReceipt: true },
      total: '250.00',
      companyName: 'Mi negocio',
      sendWhatsAppMessage: textOpener
    });

    expect(result).toMatchObject({
      status: 'ready',
      code: 'IMAGE_SHARE_USER_ACTION_REQUIRED',
      payload: { eventType: 'sale_paid' }
    });
    expect(textOpener).not.toHaveBeenCalled();
  });

  it('keeps the not-requested compatibility outcome', async () => {
    const result = await sendReceiptWhatsApp({ paymentData: { sendReceipt: false } });
    expect(result).toEqual({ status: 'not_requested', code: null });
  });

  it('does not use a sale ID as a visible receipt reference', async () => {
    const result = await sendReceiptWhatsApp({
      sale: {
        id: 'sale-internal-only',
        timestamp: '2026-09-18T12:30:00.000Z',
        total: '250.00', paymentMethod: 'cash', customerName: 'Cliente'
      },
      items: [{ name: 'Producto', quantity: 1, total: '250.00' }],
      paymentData: { sendReceipt: true },
      total: '250.00',
      companyName: 'Mi negocio'
    });

    expect(result.payload.reference).toBeNull();
  });

  it('includes only the reward and redemption confirmed by the financial response', async () => {
    const result = await sendReceiptWhatsApp({
      sale: {
        id: 'sale-loyalty-confirmed',
        folio: 'V-002',
        timestamp: '2026-09-18T12:30:00.000Z',
        total: '100.00',
        paymentMethod: 'mixed',
        customerName: 'Cliente'
      },
      items: [{ name: 'Producto', quantity: 1, total: '100.00' }],
      paymentData: { sendReceipt: true },
      loyaltyResult: {
        status: 'processed', unit_code: 'MXN', earned_amount: '3.50', redeemed_amount: '10.00'
      },
      total: '100.00',
      companyName: 'Mi negocio'
    });

    expect(result.payload.sale).toMatchObject({
      loyaltyEarnedAmount: '3.5',
      loyaltyRedeemedAmount: '10'
    });
    const imageModel = buildImageReceiptModel(result.payload);
    expect(imageModel.model.rows).toEqual(expect.arrayContaining([
      { label: 'Recompensa registrada', value: '$3.50' },
      { label: 'Canje de monedero', value: '$10.00' }
    ]));
  });

  it('shows a server-confirmed reward on a credit receipt without estimating one', async () => {
    const result = await sendReceiptWhatsApp({
      sale: {
        id: 'sale-credit-loyalty-confirmed', folio: 'V-004', timestamp: '2026-09-18T12:30:00.000Z',
        total: '100.00', balanceDue: '100.00', paymentMethod: 'fiado', customerName: 'Cliente'
      },
      items: [{ name: 'Producto', quantity: 1, total: '100.00' }],
      paymentData: { sendReceipt: true },
      loyaltyResult: {
        status: 'processed', unit_code: 'MXN', earned_amount: '2.25', redeemed_amount: '0.00'
      },
      total: '100.00',
      companyName: 'Mi negocio'
    });

    expect(result.payload.eventType).toBe('sale_credit');
    expect(result.payload.sale.loyaltyEarnedAmount).toBe('2.25');
    expect(buildImageReceiptModel(result.payload).model.rows).toContainEqual({
      label: 'Recompensa registrada', value: '$2.25'
    });
  });

  it('omits rewards when the response does not confirm a processed MXN result', async () => {
    const result = await sendReceiptWhatsApp({
      sale: {
        id: 'sale-no-loyalty', folio: 'V-003', timestamp: '2026-09-18T12:30:00.000Z',
        total: '100.00', paymentMethod: 'cash', customerName: 'Cliente'
      },
      items: [{ name: 'Producto', quantity: 1, total: '100.00' }],
      paymentData: { sendReceipt: true },
      loyaltyResult: { status: 'program_inactive', unit_code: 'MXN', earned_amount: '99.00', redeemed_amount: '5.00' },
      total: '100.00',
      companyName: 'Mi negocio'
    });

    expect(result.payload.sale.loyaltyEarnedAmount).toBeNull();
    expect(result.payload.sale.loyaltyRedeemedAmount).toBeNull();
    expect(buildImageReceiptModel(result.payload).model.rows.map((row) => row.label))
      .not.toContain('Recompensa registrada');
  });
});
