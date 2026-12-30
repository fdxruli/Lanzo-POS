import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildBatchPayload } from '../utils/buildBatchPayload';

import { batchToCloudPayload } from '../../../../services/products/productMapper';

describe('buildBatchPayload', () => {
  it('serializes an empty lot without JSON null or blank dimensions', () => {
    const batch = buildBatchPayload({
      product: { id: 'medicine' }, batchId: 'empty', features: { hasVariants: true },
      values: { attribute1: '', attribute2: '', manufacturerBatchId: 'M10' },
      parsed: { nStock: 0, nPrice: 10, nCost: 5 }
    });
    expect(batchToCloudPayload(batch)).toMatchObject({
      attributes: {}, status: 'inactive', is_active: false, committed_stock: 0, active_stock_status: 0
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('mantiene el precio padre al crear un lote físico sin abrir el editor', () => {
    const payload = buildBatchPayload({
      batchToEdit: null,
      product: { id: 'prod-physical', price: 22.98 },
      values: { notes: '', expiryDate: '', attribute1: '', attribute2: '', location: '' },
      parsed: { nStock: 20, nCost: 15, nPrice: 22.98 },
      features: { hasVariants: false },
      finalSku: null,
      isProductPriceEditing: false
    });

    expect(payload).toMatchObject({ price: 22.98, updateGlobalPrice: false });
  });

  it('actualiza el precio padre solo cuando el editor físico solicita un precio distinto', () => {
    const payload = buildBatchPayload({
      batchToEdit: null,
      product: { id: 'prod-physical', price: 22.98 },
      values: { notes: '', expiryDate: '', attribute1: '', attribute2: '', location: '' },
      parsed: { nStock: 20, nCost: 15, nPrice: 24.5 },
      features: { hasVariants: false },
      finalSku: null,
      isProductPriceEditing: true
    });

    expect(payload).toMatchObject({ price: 24.5, updateGlobalPrice: true });
  });

  it('nunca solicita actualizar el precio padre para una variante comercial', () => {
    const payload = buildBatchPayload({
      batchToEdit: { id: 'batch-variant', createdAt: '2026-01-01T00:00:00.000Z' },
      product: { id: 'prod-apparel', price: 200, hasVariants: true, rubroContext: 'apparel' },
      values: { notes: '', expiryDate: '', attribute1: 'M', attribute2: 'Negro', location: '' },
      parsed: { nStock: 2, nCost: 100, nPrice: 220 },
      features: { hasVariants: true },
      finalSku: null,
      isProductPriceEditing: true
    });

    expect(payload).toMatchObject({ price: 220, updateGlobalPrice: false });
  });

  it('conserva talla/color histórico de Apparel al editar con la función de variantes bloqueada', () => {
    const payload = buildBatchPayload({
      batchToEdit: {
        id: 'batch-historic',
        createdAt: '2026-01-01T00:00:00.000Z',
        attributes: { talla: 'M', color: 'Negro', pao: '12M' }
      },
      product: { id: 'prod-apparel', rubroContext: 'apparel', hasVariants: true },
      values: { notes: '', expiryDate: '', attribute1: '', attribute2: '', location: '' },
      parsed: { nStock: 5, nCost: 10, nPrice: 20 },
      features: { hasVariants: false },
      finalSku: 'PLAYERA-M-NEGRO-QA'
    });

    expect(payload).toMatchObject({
      id: 'batch-historic',
      sku: 'PLAYERA-M-NEGRO-QA',
      attributes: { talla: 'M', color: 'Negro', pao: '12M' }
    });
  });

  it('no conserva ni trata talla/color como Apparel para Restaurante sin rubro persistido', () => {
    const payload = buildBatchPayload({
      batchToEdit: {
        id: 'restaurant-batch',
        createdAt: '2026-01-01T00:00:00.000Z',
        attributes: { talla: 'M', color: 'Negro' }
      },
      product: { id: 'restaurant-product', name: 'Platillo' },
      values: { notes: '', expiryDate: '', attribute1: '', attribute2: '', location: '', pao: '' },
      parsed: { nStock: 5, nCost: 10, nPrice: 20 },
      features: { hasVariants: false },
      finalSku: null,
      isApparelVariant: false
    });

    expect(payload).toMatchObject({
      id: 'restaurant-batch',
      sku: null,
      attributes: null
    });
  });

  it('crea payload con variantes para lote nuevo', () => {
    const payload = buildBatchPayload({
      batchToEdit: null,
      product: { id: 'prod-1' },
      values: {
        notes: 'nota',
        expiryDate: '2026-03-15',
        attribute1: 'M',
        attribute2: 'Rojo',
        location: 'A-3'
      },
      parsed: {
        nStock: 4,
        nCost: 10,
        nPrice: 20
      },
      features: { hasVariants: true },
      finalSku: 'SKU-TEST-1'
    });

    expect(typeof payload.id).toBe('string');
    expect(payload).toMatchObject({
      productId: 'prod-1',
      cost: 10,
      price: 20,
      stock: 4,
      notes: 'nota',
      trackStock: true,
      isActive: true,
      expiryDate: '2026-03-15T00:00:00.000Z',
      alertTargetDate: '2026-03-15T00:00:00.000Z',
      alertType: 'CADUCIDAD_LEGAL',
      sku: 'SKU-TEST-1',
      attributes: {
        talla: 'M',
        color: 'Rojo'
      },
      location: 'A-3'
    });
  });

  it('mantiene id/createdAt de edicion y desactiva si stock es 0', () => {
    const payload = buildBatchPayload({
      batchToEdit: {
        id: 'batch-1',
        createdAt: '2026-01-01T00:00:00.000Z'
      },
      product: { id: 'prod-1' },
      values: {
        notes: '',
        expiryDate: '',
        attribute1: '',
        attribute2: '',
        location: ''
      },
      parsed: {
        nStock: 0,
        nCost: 6,
        nPrice: 12
      },
      features: { hasVariants: false },
      finalSku: null
    });

    expect(payload).toMatchObject({
      id: 'batch-1',
      createdAt: '2026-01-01T00:00:00.000Z',
      trackStock: false,
      isActive: false,
      attributes: null,
      sku: null
    });
  });

  it('usa la fecha manual de SHELF_LIFE como caducidad final sin sumar vida util otra vez', () => {
    const payload = buildBatchPayload({
      batchToEdit: null,
      product: {
        id: 'prod-shelf',
        expirationMode: 'SHELF_LIFE',
        shelfLifeValue: 7,
        shelfLifeUnit: 'days'
      },
      values: {
        notes: '',
        expiryDate: '2026-03-15',
        attribute1: '',
        attribute2: '',
        location: ''
      },
      parsed: {
        nStock: 5,
        nCost: 10,
        nPrice: 15
      },
      features: { hasVariants: false },
      finalSku: null
    });

    expect(payload.expiryDate).toBe('2026-03-15T00:00:00.000Z');
    expect(payload.alertTargetDate).toBe('2026-03-15T00:00:00.000Z');
    expect(payload.alertType).toBe('CADUCIDAD_LEGAL');
  });

  it('calcula caducidad automatica de SHELF_LIFE desde hoy cuando no hay fecha manual', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-01T18:00:00.000Z'));

    const payload = buildBatchPayload({
      batchToEdit: null,
      product: {
        id: 'prod-shelf',
        expirationMode: 'SHELF_LIFE',
        shelfLifeValue: 7,
        shelfLifeUnit: 'days'
      },
      values: {
        notes: '',
        expiryDate: '',
        attribute1: '',
        attribute2: '',
        location: ''
      },
      parsed: {
        nStock: 5,
        nCost: 10,
        nPrice: 15
      },
      features: { hasVariants: false },
      finalSku: null,
      businessTimeZone: 'America/Merida'
    });

    expect(payload.expiryDate).toBe('2026-03-08T00:00:00.000Z');
    expect(payload.alertTargetDate).toBe('2026-03-08T00:00:00.000Z');
    expect(payload.alertType).toBe('VIDA_UTIL_ESTIMADA');
  });

  it('calcula caducidad automatica de SHELF_LIFE con unidades en espanol', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-24T18:00:00.000Z'));

    const payload = buildBatchPayload({
      batchToEdit: null,
      product: {
        id: 'prod-shelf-months',
        expirationMode: 'SHELF_LIFE',
        shelfLifeValue: 7,
        shelfLifeUnit: 'meses'
      },
      values: {
        notes: '',
        expiryDate: '',
        attribute1: '',
        attribute2: '',
        location: ''
      },
      parsed: {
        nStock: 2,
        nCost: 10,
        nPrice: 15
      },
      features: { hasVariants: false },
      finalSku: null,
      businessTimeZone: 'America/Merida'
    });

    expect(payload.expiryDate).toBe('2027-01-24T00:00:00.000Z');
    expect(payload.alertTargetDate).toBe('2027-01-24T00:00:00.000Z');
    expect(payload.alertType).toBe('VIDA_UTIL_ESTIMADA');
  });

  it('calcula la vida útil desde el día calendario de la zona del negocio cerca de medianoche', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-01T02:30:00.000Z'));

    const createPayload = (businessTimeZone) => buildBatchPayload({
      batchToEdit: null,
      product: {
        id: 'prod-shelf-midnight',
        expirationMode: 'SHELF_LIFE',
        shelfLifeValue: 1,
        shelfLifeUnit: 'days'
      },
      values: { notes: '', expiryDate: '', attribute1: '', attribute2: '', location: '' },
      parsed: { nStock: 1, nCost: 5, nPrice: 10 },
      features: { hasVariants: false },
      finalSku: null,
      businessTimeZone
    });

    expect(createPayload('America/Merida').expiryDate).toBe('2026-03-01T00:00:00.000Z');
    expect(createPayload('UTC').expiryDate).toBe('2026-03-02T00:00:00.000Z');
  });

  it('mantiene CADUCIDAD_LEGAL para STRICT con fecha explicita y lote fabricante', () => {
    const payload = buildBatchPayload({
      batchToEdit: null,
      product: {
        id: 'prod-strict',
        expirationMode: 'STRICT'
      },
      values: {
        notes: '',
        expiryDate: '2026-04-10',
        manufacturerBatchId: 'FAB-001',
        attribute1: '',
        attribute2: '',
        location: ''
      },
      parsed: {
        nStock: 3,
        nCost: 10,
        nPrice: 15
      },
      features: { hasVariants: false },
      finalSku: null
    });

    expect(payload.expiryDate).toBe('2026-04-10T00:00:00.000Z');
    expect(payload.alertTargetDate).toBe('2026-04-10T00:00:00.000Z');
    expect(payload.alertType).toBe('CADUCIDAD_LEGAL');
    expect(payload.manufacturerBatchId).toBe('FAB-001');
  });

  it('mantiene validacion de lote fabricante obligatorio para STRICT', () => {
    expect(() => buildBatchPayload({
      batchToEdit: null,
      product: {
        id: 'prod-strict',
        expirationMode: 'STRICT'
      },
      values: {
        notes: '',
        expiryDate: '2026-04-10',
        manufacturerBatchId: '',
        attribute1: '',
        attribute2: '',
        location: ''
      },
      parsed: {
        nStock: 3,
        nCost: 10,
        nPrice: 15
      },
      features: { hasVariants: false },
      finalSku: null
    })).toThrow('El Lote de Fabricante es obligatorio bajo el modo Estricto.');
  });

  it('mantiene fechas y alertType nulos para NONE sin fecha', () => {
    const payload = buildBatchPayload({
      batchToEdit: null,
      product: {
        id: 'prod-none',
        expirationMode: 'NONE'
      },
      values: {
        notes: '',
        expiryDate: '',
        attribute1: '',
        attribute2: '',
        location: ''
      },
      parsed: {
        nStock: 3,
        nCost: 10,
        nPrice: 15
      },
      features: { hasVariants: false },
      finalSku: null
    });

    expect(payload.expiryDate).toBeNull();
    expect(payload.alertTargetDate).toBeNull();
    expect(payload.alertType).toBeNull();
  });
});
