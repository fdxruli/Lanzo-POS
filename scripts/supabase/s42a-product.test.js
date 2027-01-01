import { expect, test } from 'vitest';
import { buildProductFormPayload } from '../../src/components/products/form-v2/domain/buildProductFormPayload';
import { productLocalRepository } from '../../src/services/products/productLocalRepository';
import { productToCloudPayload, batchToCloudPayload } from '../../src/services/products/productMapper';

test('ordinary tracked unit in the POS creates FIFO even without expiration', async () => {
  for (const stock of [0, 4]) {
    const form = buildProductFormPayload(
      {
        id: 'synthetic-unit',
        name: 'Unidad',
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
    expect(mapped.batch_management).toEqual({ enabled: true, selectionStrategy: 'fifo' });
    expect(batches.map(batchToCloudPayload)).toHaveLength(stock ? 1 : 0);
  }
});
