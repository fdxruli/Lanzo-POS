import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';

const outputPath = process.env.SUPPLIER_QA_PRECACHE_OUTPUT
  || path.resolve('docs/reports/SUPPLIER-CATALOG-01-R12-PRECACHE.json');
const budgetBytes = 6_725_000;
const workerSource = await readFile('dist/sw.js', 'utf8');
const uniqueUrls = [...new Set(Array.from(
  workerSource.matchAll(/[,{](?:url|"url"):"([^"]+)"/g),
  (match) => match[1]
))].sort();
const records = await Promise.all(uniqueUrls.map(async (url) => ({
  url,
  bytes: (await stat(path.join('dist', url))).size
})));
const totalBytes = records.reduce((sum, record) => sum + record.bytes, 0);
const assetNames = await readdir('dist/assets');
const supplierAssets = assetNames.filter((name) => /^(?:SupplierCatalogPage|supplierImport\.worker)-[^/]+\.(?:js|css)$/.test(name));
const startupWorkerAssets = records.filter(({ url }) => /\.worker-/i.test(url)).map(({ url }) => url);
const cashClose = assetNames.filter((name) => /^CashCloseReceiptDialog-[^/]+\.(?:js|css)$/.test(name));
const report = {
  budgetBytes,
  totalBytes,
  marginBytes: budgetBytes - totalBytes,
  uniqueEntryCount: records.length,
  withinBudget: totalBytes <= budgetBytes,
  supplierAssets,
  supplierAssetsInPrecache: supplierAssets.filter((name) => uniqueUrls.includes(`assets/${name}`)),
  startupWorkerAssets,
  cashCloseAssets: cashClose,
  cashClosePresent: ['js', 'css'].every((extension) => cashClose.some((name) => name.endsWith(`.${extension}`))),
  records
};
if (!report.withinBudget || report.supplierAssetsInPrecache.length > 0
  || !report.cashClosePresent || report.startupWorkerAssets.length !== 1
  || !/^assets\/bot\.worker-[A-Za-z0-9_-]+\.js$/.test(report.startupWorkerAssets[0] || '')) {
  throw new Error(`R12_PRECACHE_ACCEPTANCE_FAILED:${JSON.stringify({
    withinBudget: report.withinBudget,
    supplierAssetsInPrecache: report.supplierAssetsInPrecache,
    cashClosePresent: report.cashClosePresent,
    startupWorkerAssets: report.startupWorkerAssets
  })}`);
}
await import('node:fs/promises').then(({ writeFile }) => writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`));
process.stdout.write(`${JSON.stringify({ outputPath, report }, null, 2)}\n`);
