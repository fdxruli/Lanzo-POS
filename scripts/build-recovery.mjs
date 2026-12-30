import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Hash the final bytes after Vite's CSS and preload URL substitutions.
export function writeRecovery(dir) {
  const { buildId } = JSON.parse(readFileSync(join(dir, 'build-info.json'), 'utf8'));
  const critical = {};
  for (const name of readdirSync(join(dir, 'assets'))) {
    if (!/^(index|vendor_react|vendor_icons|databaseRuntime|PosApplicationBootstrap|App)-[\w-]+\.(js|css)$/.test(name)) continue;
    const data = readFileSync(join(dir, 'assets', name));
    critical['/assets/' + name] = createHash('sha256').update(data).digest('hex');
  }
  const index = readFileSync(join(dir, 'index.html'), 'utf8');
  const entry = index.match(/<script type="module"[^>]* src="([^"]+)"/)?.[1];
  if (!Object.hasOwn(critical, entry) || !index.includes(buildId)) throw Error('Missing recovery entry');
  const recovery = readFileSync('scripts/recovery.html', 'utf8')
    .replace('__ENTRY__', JSON.stringify(entry))
    .replace('__RESOURCES__', JSON.stringify(critical)).replace('__BUILD__', buildId);
  writeFileSync(join(dir, 'recovery.html'), recovery);
}
