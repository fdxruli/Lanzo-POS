import path from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { TraceMap, originalPositionFor } from '@jridgewell/trace-mapping';

const root = process.argv[2];
const prefix = process.argv[3] || 'docs/reports/SUPPLIER-CATALOG-01-R17';
const data = JSON.parse(readFileSync(process.argv[4] || prefix + '-DIAGNOSTIC.json', 'utf8'));
const sources = new Map();
const dexie = new TraceMap(readFileSync('node_modules/dexie/dist/dexie.min.js.map', 'utf8'));
function locate({ source, position }) {
  if (!source || position < 0 || path.basename(source) !== source) return null;
  if (!sources.has(source)) {
    const file = path.join(root, 'assets', source);
    sources.set(source, { text: readFileSync(file, 'utf8'), map: new TraceMap(readFileSync(file + '.map', 'utf8')) });
  }
  const { text, map } = sources.get(source);
  const before = text.slice(0, position);
  const location = originalPositionFor(map, { line: before.split('\n').length, column: position - before.lastIndexOf('\n') - 1 });
  if (location.source?.endsWith('/dexie/dist/dexie.min.js')) {
    const mapped = originalPositionFor(dexie, location);
    return { ...mapped, source: 'node_modules/dexie/dist/' + mapped.source };
  }
  return { ...location, source: location.source?.replace(/^.*Lanzo-POS\//, '') };
}
const result = data.scenarios.map(({ frames, timingsMs, counters }) => ({
  timingsMs, counters,
  callbacks: frames.flatMap(frame => frame.scripts.filter(s => s.ms >= 50).map(script => ({
    phase: frame.phase, ...script, location: locate(script)
  }))).sort((a, b) => b.ms - a.ms)
}));
writeFileSync(prefix + '-ATTRIBUTION.json', JSON.stringify(result, null, 2) + '\n');
