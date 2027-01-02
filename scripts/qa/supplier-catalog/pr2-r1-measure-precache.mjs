import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const args = Object.fromEntries(process.argv.slice(2).map((value) => {
  const [key, ...rest] = value.replace(/^--/u, '').split('=');
  return [key, rest.join('=')];
}));
const distDir = path.resolve(args.dist || 'dist');
const outputPath = args.output ? path.resolve(args.output) : null;
const workerPath = path.join(distDir, 'sw.js');
const worker = await readFile(workerPath, 'utf8');
const manifestEntries = [...worker.matchAll(/\{"revision":(null|"[^"]*"),"url":"([^"]+)"\}/gu)]
  .map((entry) => ({ revision: entry[1] === 'null' ? null : JSON.parse(entry[1]), url: entry[2] }));
if (!manifestEntries.length) throw new Error(`WORKBOX_PRECACHE_MANIFEST_NOT_FOUND:${workerPath}`);
const uniqueEntries = [...new Map(manifestEntries.map((entry) => [entry.url, entry])).values()];
if (!uniqueEntries.length) throw new Error('WORKBOX_PRECACHE_MANIFEST_EMPTY');

const records = [];
for (const entry of uniqueEntries) {
  const relativePath = decodeURIComponent(entry.url.replace(/^\//u, '').split('?')[0]);
  const filePath = path.join(distDir, relativePath);
  const bytes = await readFile(filePath);
  records.push({
    url: entry.url,
    revision: entry.revision,
    bytes: (await stat(filePath)).size,
    sha256: createHash('sha256').update(bytes).digest('hex')
  });
}

const gitRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const gitSha = args.sha || execFileSync('git', ['rev-parse', 'HEAD'], { cwd: gitRoot, encoding: 'utf8' }).trim();
const report = {
  kind: args.kind || 'unlabeled',
  gitSha,
  node: process.version,
  npm: execFileSync('npm', ['--version'], { cwd: gitRoot, encoding: 'utf8' }).trim(),
  buildProfile: {
    viteSupabaseUrl: process.env.VITE_SUPABASE_URL || null,
    viteSupabasePublishableKey: process.env.VITE_SUPABASE_PUBLISHABLE_KEY || null,
    adminPwaBuildRequired: process.env.LANZO_ADMIN_PWA_BUILD_REQUIRED || null
  },
  workboxVersion: worker.match(/workbox:core:([\d.]+)/u)?.[1] || null,
  workboxManifestEntryCount: manifestEntries.length,
  uniqueEntryCount: uniqueEntries.length,
  totalBytes: records.reduce((sum, record) => sum + record.bytes, 0),
  budgetBytes: 6_725_000,
  marginBytes: 6_725_000 - records.reduce((sum, record) => sum + record.bytes, 0),
  records
};

if (outputPath) {
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`);
}
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
