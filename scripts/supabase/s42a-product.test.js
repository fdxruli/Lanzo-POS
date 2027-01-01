import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { expect, test } from 'vitest';
import { buildProductFormPayload } from '../../src/components/products/form-v2/domain/buildProductFormPayload';
import { productLocalRepository } from '../../src/services/products/productLocalRepository';
import { productToCloudPayload, batchToCloudPayload } from '../../src/services/products/productMapper';

test('ordinary tracked piece products map to the restricted FIFO model', async () => {
  const products = [];
  const inputs = [
    { id: 's42a-ordinary-pilot-unit', name: 'Unidad piloto ordinaria', stock: 0 },
    { id: 's42a-ordinary-pilot-unit-2', name: 'Unidad piloto ordinaria 2', stock: 0 },
    { id: 's42a-ordinary-positive-stock-demo', name: 'Unidad inicial positiva', stock: 4 }
  ];
  for (const { id, name, stock } of inputs) {
    const form = buildProductFormPayload(
      {
        id,
        name,
        price: 100,
        cost: 20,
        stock,
        trackStock: true,
        unit: 'pieza',
        saleMode: 'unit',
        expirationMode: 'NONE',
        wholesaleTiers: [],
        quickVariants: []
      },
      { activeRubro: 'abarrotes' }
    );
    const { product, batches } = await productLocalRepository.prepareProduct(form);
    const mapped = productToCloudPayload(product);
    expect(mapped).toMatchObject({
      track_stock: true,
      sale_type: 'unit',
      product_type: 'sellable',
      bulk_data: { sale: { unit: 'pza' } },
      recipe: [],
      modifiers: [],
      wholesale_tiers: [],
      prescription_type: null
    });
    expect(mapped.requires_prescription).toBeUndefined();
    expect(mapped.expiration_mode).toBe('NONE');
    expect(mapped.conversion_factor).toEqual({ enabled: false, purchaseUnit: '', factor: '' });
    expect(mapped.batch_management).toEqual({ enabled: true, selectionStrategy: 'fifo' });
    const cloudBatches = batches.map(batchToCloudPayload);
    expect(cloudBatches).toHaveLength(stock ? 1 : 0);
    if (stock === 0) products.push({ product: mapped, initialBatches: cloudBatches });
  }
  if (process.env.S42A_PRODUCT_PAYLOAD_PATH) {
    const path = process.env.S42A_PRODUCT_PAYLOAD_PATH;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ products }));
  }
});
