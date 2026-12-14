import { describe, expect, it } from 'vitest';
import {
  batchToCloudPayload,
  cloudBatchToLocal,
  cloudProductToLocal,
  productToCloudPayload
} from '../productMapper';
import { resolveProductRubroContext } from '../apparelSku';

describe('Apparel variant SKU cloud mapping', () => {
  it('sends and restores the persisted variant SKU and its normalized uniqueness key', () => {
    const payload = batchToCloudPayload({
      id: 'apparel-batch-l-blue',
      productId: 'apparel-product',
      sku: 'PLAYERA-L-AZUL-QA',
      attributes: { talla: 'L', color: 'Azul' }
    });

    expect(payload).toMatchObject({
      id: 'apparel-batch-l-blue',
      product_id: 'apparel-product',
      sku: 'PLAYERA-L-AZUL-QA',
      sku_key: 'playera-l-azul-qa',
      attributes: { talla: 'L', color: 'Azul' }
    });
    expect(cloudBatchToLocal({
      ...payload, license_id: 'tenant-apparel', deleted_at: null, server_version: 3
    })).toMatchObject({
      id: 'apparel-batch-l-blue',
      productId: 'apparel-product',
      sku: 'PLAYERA-L-AZUL-QA',
      skuKey: 'playera-l-azul-qa',
      attributes: { talla: 'L', color: 'Azul' },
      serverVersion: 3
    });
  });

  it('preserves a pharmacy calendar expiry through Cloud serialization and reload', () => {
    const payload = batchToCloudPayload({
      id: 'vi-lot', productId: 'medicine-vi', expiryDate: '2026-11-18T00:00:00.000Z'
    });
    expect(payload.expiry_date).toBe('2026-11-18T00:00:00.000Z');
    expect(cloudBatchToLocal(payload).expiryDate).toBe('2026-11-18T00:00:00.000Z');
  });

  it('carries the persisted discriminator for every canonical rubro through Cloud metadata', () => {
    const apparelPayload = productToCloudPayload({
      id: 'apparel-product',
      name: 'Playera QA SKU',
      rubroContext: 'apparel'
    });
    expect(apparelPayload.metadata.rubro_context).toBe('apparel');
    expect(cloudProductToLocal(apparelPayload).rubroContext).toBe('apparel');

    const hardwarePayload = productToCloudPayload({
      id: 'hardware-product',
      name: 'Tornillo',
      rubroContext: 'hardware'
    });
    expect(hardwarePayload.metadata.rubro_context).toBe('hardware');
    expect(cloudProductToLocal(hardwarePayload).rubroContext).toBe('hardware');

    expect(cloudProductToLocal({
      id: 'historic-apparel-product',
      metadata: { rubroContext: 'Ropa' }
    }).rubroContext).toBe('apparel');

    for (const rubro of [
      'abarrotes', 'farmacia', 'food_service', 'hardware', 'apparel', 'verduleria/fruteria', 'otro'
    ]) {
      const roundTrip = cloudProductToLocal(productToCloudPayload({
        id: `rubro-${rubro}`, name: 'Producto de prueba', rubroContext: rubro
      }));
      expect(roundTrip.rubroContext).toBe(rubro);
    }
    expect(productToCloudPayload({ id: 'unknown-rubro', rubroContext: 'rubro-ajeno' }).metadata)
      .not.toHaveProperty('rubro_context');
  });

  it('resolves historical context from persisted metadata or local variant evidence only', () => {
    expect(resolveProductRubroContext({ metadata: { rubroContext: 'ropa' } }, ['food_service']))
      .toBe('apparel');
    expect(resolveProductRubroContext({}, ['apparel'])).toBeNull();
    expect(resolveProductRubroContext({ attributes: { talla: 'M', color: 'Negro' } }, ['food_service']))
      .toBeNull();
    expect(resolveProductRubroContext({ hasVariants: true, quickVariants: [{ talla: 'M' }] }, ['food_service']))
      .toBe('apparel');
    expect(resolveProductRubroContext({}, ['apparel', 'food_service'])).toBeNull();
  });
});
