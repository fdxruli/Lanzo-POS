// @vitest-environment node
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
import { rechartsHelpersPlugin } from './recharts-helpers.mjs';

const resolve = createRequire(import.meta.url).resolve;

it('shares only exact Area and Bar helper groups and preserves all other source', () => {
  const plugin = rechartsHelpersPlugin();
  for (const chart of ['Area', 'Bar']) {
    const path = resolve(`recharts/es6/cartesian/${chart}.js`).replaceAll('\\', '/');
    const source = readFileSync(path, 'utf8');
    const { code } = plugin.transform(source, path);
    let restored = code;
    for (const [id, lines] of [['object-spread', 5], ['object-rest', 2], ['extends', 1]]) {
      const moduleId = 'virtual:recharts-' + id;
      const original = plugin.load(plugin.resolveId(moduleId)).split('export {')[0];
      const shared = code.split('\n').find(line => line.endsWith(`from '${moduleId}';`));
      expect(shared).toBeDefined();
      restored = restored.replace(shared + '\n'.repeat(lines), original);
      const drift = source.replace(original, original.replace('function ', 'function changed_'));
      expect(plugin.transform(drift, path).code).not.toContain(moduleId);
    }
    expect(restored).toBe(source);
    expect(plugin.transform(source, '/src/dashboard.js')).toBeNull();
  }
});
