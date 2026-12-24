import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
import { rechartsHelpersPlugin } from './recharts-helpers.mjs';

const resolve = createRequire(import.meta.url).resolve;

it('shares the installed Area and Bar helpers verbatim and leaves unrelated code intact', () => {
  const plugin = rechartsHelpersPlugin();
  const sharedId = plugin.resolveId('virtual:recharts-object-spread');
  for (const chart of ['Area', 'Bar']) {
    const path = resolve(`recharts/es6/cartesian/${chart}.js`);
    const source = readFileSync(path, 'utf8');
    const { code } = plugin.transform(source, path.replaceAll('\\', '/'));
    const original = plugin.load(sharedId).split('export {')[0];
    expect(code.replace(/^import .* from 'virtual:recharts-object-spread';\n{5}/m, original)).toBe(source);
    expect(plugin.transform(source, '/src/dashboard.js')).toBeNull();
    expect(plugin.transform(source.replace('function ownKeys', 'function ownKeysChanged'), path)).toBeNull();
  }
});
