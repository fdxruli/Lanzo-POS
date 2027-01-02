import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const args = Object.fromEntries(process.argv.slice(2).map((value) => {
  const [key, ...rest] = value.replace(/^--/u, '').split('=');
  return [key, rest.join('=')];
}));
const basePath = path.resolve(args.base || 'docs/reports/SUPPLIER-CATALOG-02-R1-BASE-MANIFEST.json');
const candidatePath = path.resolve(args.candidate || 'docs/reports/SUPPLIER-CATALOG-02-R1-CANDIDATE-MANIFEST-FINAL.json');
const noEnvironmentPath = path.resolve(args.noenv || 'docs/reports/SUPPLIER-CATALOG-02-R1-NOENV-MANIFEST.json');
const candidateAuditPath = path.resolve(args.audit || 'docs/reports/SUPPLIER-CATALOG-02-R1-PRECACHE-CANDIDATE.json');
const outputPath = path.resolve(args.output || 'docs/reports/SUPPLIER-CATALOG-02-PRECACHE.json');
const [base, candidate, noEnvironment, audit] = await Promise.all([
  basePath, candidatePath, noEnvironmentPath, candidateAuditPath
].map(async (file) => JSON.parse(await readFile(file, 'utf8'))));

const logicalName = (url) => url.replace(/-[A-Za-z0-9_-]+(?=\.(?:js|css)$)/u, '~hash');
const byLogicalName = (records) => new Map(records.map((record) => [logicalName(record.url), record]));
const baseLogical = byLogicalName(base.records);
const candidateLogical = byLogicalName(candidate.records);
const allLogicalNames = [...new Set([...baseLogical.keys(), ...candidateLogical.keys()])].sort();
const resourceChanges = allLogicalNames.map((name) => {
  const before = baseLogical.get(name);
  const after = candidateLogical.get(name);
  return {
    logicalName: name,
    baseBytes: before?.bytes ?? null,
    candidateBytes: after?.bytes ?? null,
    deltaBytes: (after?.bytes ?? 0) - (before?.bytes ?? 0),
    digestChanged: Boolean(before && after && before.sha256 !== after.sha256)
  };
}).filter((entry) => entry.baseBytes !== entry.candidateBytes || entry.digestChanged);
const sameSizeDigestChanges = resourceChanges.filter((entry) => entry.baseBytes === entry.candidateBytes
  && entry.digestChanged).length;
const botWorkers = candidate.records.filter((entry) => /(?:^|\/)bot\.worker-[^/]+\.js$/u.test(entry.url));
const supplierPrecache = candidate.records.filter((entry) => /SupplierCatalogPage|supplierImport\.worker/u.test(entry.url));
const cashClose = audit.cashCloseAssets;

const report = {
  title: 'SUPPLIER-CATALOG-02 R1 exact Workbox BASE/Candidate comparison',
  buildProfile: candidate.buildProfile,
  runtime: { node: candidate.node, npm: candidate.npm, workboxVersion: candidate.workboxVersion },
  budgetBytes: candidate.budgetBytes,
  base: {
    gitSha: base.gitSha,
    manifestEntryCount: base.workboxManifestEntryCount,
    uniqueEntryCount: base.uniqueEntryCount,
    totalBytes: base.totalBytes,
    marginBytes: base.marginBytes,
    exactInventory: path.basename(basePath)
  },
  candidate: {
    gitSha: args['candidate-sha'] || candidate.gitSha,
    sourceBuildSha: candidate.gitSha,
    manifestEntryCount: candidate.workboxManifestEntryCount,
    uniqueEntryCount: candidate.uniqueEntryCount,
    totalBytes: candidate.totalBytes,
    marginBytes: candidate.marginBytes,
    exactInventory: path.basename(candidatePath),
    withinBudget: candidate.totalBytes <= candidate.budgetBytes
  },
  baseCandidateDeltaBytes: candidate.totalBytes - base.totalBytes,
  logicalResourceChanges: resourceChanges,
  sameSizeDigestChangedResourceCount: sameSizeDigestChanges,
  requiredOfflineResources: {
    cashCloseAssets: cashClose.map((name) => ({
      name,
      bytes: audit.records.find((record) => record.url.endsWith(name))?.bytes ?? null
    })),
    cashClosePresent: audit.cashClosePresent,
    precachedWorkers: botWorkers,
    onlyBotWorkerPrecached: botWorkers.length === 1 && supplierPrecache.length === 0,
    supplierAssets: audit.supplierAssets,
    supplierAssetsInPrecache: supplierPrecache
  },
  noEnvironmentProfile: {
    buildProfile: noEnvironment.buildProfile,
    entryCount: noEnvironment.uniqueEntryCount,
    totalBytes: noEnvironment.totalBytes,
    deltaFromCandidateBytes: noEnvironment.totalBytes - candidate.totalBytes,
    exactUrlEntriesMissingFromNoEnvironment: candidate.records.filter((entry) => !noEnvironment.records.some((other) => other.url === entry.url)).length,
    exactUrlEntriesOnlyInNoEnvironment: noEnvironment.records.filter((entry) => !candidate.records.some((other) => other.url === entry.url)).length,
    logicalResourcesWithDifferentSize: allLogicalNames.filter((name) => (
      (candidateLogical.get(name)?.bytes ?? null) !== (byLogicalName(noEnvironment.records).get(name)?.bytes ?? null)
    )).map((name) => ({
      logicalName: name,
      syntheticBytes: candidateLogical.get(name)?.bytes ?? null,
      noEnvironmentBytes: byLogicalName(noEnvironment.records).get(name)?.bytes ?? null
    })),
    comparableAsOptimization: false,
    explanation: 'This build omitted the synthetic Supabase profile and emitted a different Workbox/module graph; its 3.94 MB total is not comparable to the required CI profile.'
  }
};

await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`);
process.stdout.write(`${JSON.stringify({ outputPath, candidate: report.candidate, deltaBytes: report.baseCandidateDeltaBytes,
  cashClosePresent: report.requiredOfflineResources.cashClosePresent,
  precachedWorkers: report.requiredOfflineResources.precachedWorkers.map((entry) => entry.url),
  supplierAssetsInPrecache: report.requiredOfflineResources.supplierAssetsInPrecache,
  noEnvironment: { totalBytes: noEnvironment.totalBytes, deltaFromCandidateBytes: report.noEnvironmentProfile.deltaFromCandidateBytes,
    logicalResourcesWithDifferentSize: report.noEnvironmentProfile.logicalResourcesWithDifferentSize } }, null, 2)}\n`);

if (report.candidate.manifestEntryCount !== 44 || !report.candidate.withinBudget
  || !report.requiredOfflineResources.cashClosePresent || !report.requiredOfflineResources.onlyBotWorkerPrecached) {
  throw new Error('SUPPLIER_CATALOG_R1_PRECACHE_CONTRACT_FAILED');
}
