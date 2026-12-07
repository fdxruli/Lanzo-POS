/* @vitest-environment jsdom */

import 'fake-indexeddb/auto';

import { performance } from 'node:perf_hooks';
import Dexie from 'dexie';
import { afterAll, describe, expect, it } from 'vitest';
import { closeTenantRuntime, openTenantRuntime } from '../../db/tenantRuntimeRouter';
import { STORES } from '../../db/dexie';
import { productsRepository } from '../../db/products';
import { findBarcodeConflictsInTable } from '../../db/barcodeDuplicates';
import { localTenantAccessController } from '../../tenant/localTenantPolicy';

const runBenchmark = process.env.RUN_CATALOG_IMPORT_BENCHMARK === '1';
const existingCounts = [1003, 2003, 10000];
const importedCount = 500;
const repetitions = 5;
let activeDatabaseName = null;
let database = null;

const makeExistingProducts = (count) => Array.from({ length: count }, (_, index) => ({
  id: `existing-${String(index).padStart(6, '0')}`,
  name: `Synthetic existing ${index}`,
  barcode: index === 0 ? 'I 000000000' : `E${String(index).padStart(7, '0')}`,
  isActive: true
}));

const makeImportedBarcodes = () => Array.from({ length: importedCount }, (_, index) => (
  `I${String(index).padStart(9, '0')}`
));

const median = (values) => {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)];
};

const resetDestination = async (count) => {
  const products = makeExistingProducts(count);
  await database.table(STORES.MENU).clear();
  await database.table(STORES.MENU).bulkPut(products);
  return products;
};

describe.skipIf(!runBenchmark)('portable catalog barcode validation benchmark (synthetic fake-indexeddb)', () => {
  afterAll(async () => {
    closeTenantRuntime();
    localTenantAccessController.reset();
    if (activeDatabaseName) await Dexie.delete(activeDatabaseName);
  });

  it('compares five validation runs per catalog size and checks identical conflict results', async () => {
    const alias = `license-id:catalog-validation-benchmark-${crypto.randomUUID()}`;
    const identity = { primary: alias, aliases: [alias] };
    localTenantAccessController.grant(identity, 'catalog-validation-benchmark');
    const runtime = await openTenantRuntime(identity);
    database = runtime.database;
    activeDatabaseName = runtime.database.name;
    const importedBarcodes = makeImportedBarcodes();

    const result = [];
    for (const existingCount of existingCounts) {
      const products = await resetDestination(existingCount);
      const snapshot = await database.table(STORES.MENU).toArray();
      const snapshotMenuTable = {
        filter: (predicate) => ({ toArray: async () => snapshot.filter(predicate) })
      };
      const runs = [];
      for (let repeat = 0; repeat < repetitions; repeat += 1) {
        const observed = [];
        let duplicateValidationMs = 0;
        let fullMenuValidationScans = 0;
        let mapBuilds = 0;
        let mapBuildMs = 0;
        let lookupMs = 0;

        if (typeof productsRepository.createImportBarcodeValidationContext === 'function') {
          await database.transaction('rw', [database.table(STORES.MENU)], async () => {
            await database.table(STORES.MENU).get(snapshot[0]?.id);
            const buildStartedAt = performance.now();
            const context = productsRepository.createImportBarcodeValidationContext(snapshot);
            mapBuildMs = performance.now() - buildStartedAt;
            mapBuilds += 1;
            for (const barcode of importedBarcodes) {
              const keepTransactionActive = database.table(STORES.MENU).get(snapshot[0]?.id);
              const lookupStartedAt = performance.now();
              const conflicts = await productsRepository.getBarcodeConflictsForImport(barcode, null, context);
              lookupMs += performance.now() - lookupStartedAt;
              await keepTransactionActive;
              observed.push(conflicts.map(({ id }) => id));
            }
          });
          duplicateValidationMs = mapBuildMs + lookupMs;
        } else {
          for (const barcode of importedBarcodes) {
            const scanStartedAt = performance.now();
            const conflicts = await findBarcodeConflictsInTable(snapshotMenuTable, barcode);
            duplicateValidationMs += performance.now() - scanStartedAt;
            fullMenuValidationScans += 1;
            observed.push(conflicts.map(({ id }) => id));
          }
        }

        const expected = importedBarcodes.map((_, index) => (
          index === 0 ? [products[0].id] : []
        ));
        expect(observed).toEqual(expected);
        expect(await database.table(STORES.MENU).count()).toBe(existingCount);
        runs.push({
          duplicateValidationMs,
          mapBuildMs,
          lookupMs,
          fullMenuValidationScans,
          mapBuilds,
          integrity: JSON.stringify(observed) === JSON.stringify(expected)
        });
      }

      result.push({
        existingProducts: existingCount,
        importedProducts: importedCount,
        repetitions,
        medianDuplicateValidationMs: median(runs.map((run) => run.duplicateValidationMs)),
        medianMapBuildMs: median(runs.map((run) => run.mapBuildMs)),
        medianLookupMs: median(runs.map((run) => run.lookupMs)),
        medianFullMenuValidationScans: median(runs.map((run) => run.fullMenuValidationScans)),
        medianMapBuilds: median(runs.map((run) => run.mapBuilds)),
        allIntegrityChecksPassed: runs.every((run) => run.integrity),
        runs
      });
    }

    console.info('CATALOG_BARCODE_VALIDATION_BENCHMARK', JSON.stringify({
      version: process.env.CATALOG_IMPORT_BENCHMARK_VERSION || 'current',
      storage: 'fake-indexeddb snapshot with in-memory scan fixture; synthetic validation phase only',
      result
    }));
  }, 300_000);
});
