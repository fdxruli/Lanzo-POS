import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [baseArgument, candidateArgument, outputArgument, baseCommitArgument] = process.argv.slice(2);
if (!baseArgument || !candidateArgument || !outputArgument || !/^[a-f0-9]{40}$/i.test(baseCommitArgument || '')) {
  throw new Error('Usage: node precache-audit.mjs <base-dist> <candidate-dist> <output-json> <base-commit-sha>');
}

const root = fileURLToPath(new URL('../../../', import.meta.url));
const readPrecache = async (directory) => {
  const worker = await readFile(path.join(directory, 'sw.js'), 'utf8');
  // Keep the same extraction as adminPwaArchitecture.test.js. That test
  // separately asserts that the generated worker has no duplicate URLs.
  const urls = Array.from(worker.matchAll(/[,{](?:url|"url"):"([^"]+)"/g), (match) => match[1]);
  const uniqueUrls = [...new Set(urls)];
  if (urls.length !== uniqueUrls.length) {
    throw new Error(`Duplicate Service Worker precache URLs in ${directory}`);
  }
  const files = await Promise.all(uniqueUrls.map(async (url) => ({
    url,
    bytes: (await stat(path.join(path.resolve(directory), url))).size,
  })));
  const scripts = files.filter((file) => file.url.endsWith('.js'));
  const largestScript = [...scripts].sort((left, right) => right.bytes - left.bytes)[0] || null;
  return {
    directory: path.resolve(directory),
    entries: files.length,
    totalBytes: files.reduce((sum, file) => sum + file.bytes, 0),
    scripts: scripts.length,
    scriptBytes: scripts.reduce((sum, file) => sum + file.bytes, 0),
    largestScript,
    files: files.sort((left, right) => left.url.localeCompare(right.url)),
  };
};
const logicalName = (url) => url.split('/').at(-1).replace(/-[A-Za-z0-9_-]{6,}(?=\.)/u, '');
const base = await readPrecache(path.resolve(baseArgument));
const candidate = await readPrecache(path.resolve(candidateArgument));
const countLogicalNames = (files) => files.reduce((counts, file) => {
  const key = logicalName(file.url);
  counts.set(key, (counts.get(key) || 0) + 1);
  return counts;
}, new Map());
const baseNames = countLogicalNames(base.files);
const candidateNames = countLogicalNames(candidate.files);
const logicalChanges = [...new Set([...baseNames.keys(), ...candidateNames.keys()])]
  .sort()
  .map((name) => ({ name, base: baseNames.get(name) || 0, candidate: candidateNames.get(name) || 0 }))
  .filter((entry) => entry.base !== entry.candidate);
const budgetBytes = 6_675_000;
const workboxPerFileBytes = 3 * 1024 * 1024;
const result = {
  baseCommit: baseCommitArgument,
  limits: {
    totalBytes: budgetBytes,
    workboxPerFileBytes,
    viteChunkSizeWarningLimitKB: 1000,
    workboxSetting: 'vite.config.js: injectManifest.maximumFileSizeToCacheInBytes',
    viteWarningSetting: 'vite.config.js: build.chunkSizeWarningLimit',
  },
  delta: {
    entries: candidate.entries - base.entries,
    totalBytes: candidate.totalBytes - base.totalBytes,
    scriptEntries: candidate.scripts - base.scripts,
    scriptBytes: candidate.scriptBytes - base.scriptBytes,
  },
  margins: {
    candidateTotalBytes: budgetBytes - candidate.totalBytes,
    candidateLargestScriptBytes: workboxPerFileBytes - (candidate.largestScript?.bytes || 0),
  },
  logicalChanges,
  base,
  candidate,
};
const output = path.resolve(outputArgument);
await mkdir(path.dirname(output), { recursive: true });
await writeFile(output, `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify({
  output,
  base: { entries: base.entries, totalBytes: base.totalBytes, scripts: base.scripts, scriptBytes: base.scriptBytes, largestScript: base.largestScript },
  candidate: { entries: candidate.entries, totalBytes: candidate.totalBytes, scripts: candidate.scripts, scriptBytes: candidate.scriptBytes, largestScript: candidate.largestScript },
  delta: result.delta,
  margins: result.margins,
  logicalChanges,
}, null, 2));
