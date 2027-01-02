// @vitest-environment node
import { expect, it } from 'vitest';
import { parseAst } from 'rollup/parseAst';
import { adminStringPool } from './admin-string-pool.mjs';

const transform = (code, name = 'App', sourcemap = false) =>
  adminStringPool().renderChunk.handler.call({ parse: parseAst }, code, { name }, { sourcemap });

it('shares values and preserves quoted object keys, imports and directives', () => {
  const literal = '"Texto histórico repetido"';
  const source = 'import f from ' + literal + ';function run(){' + literal +
    ';return {' + literal + ':f(' + literal + ',[' + literal + ',' + literal + '])}}';
  const { code } = transform(source);
  expect(code.length).toBeLessThan(source.length);
  const [pool, dependency, fn] = parseAst(code).body;
  expect(pool.declarations[0].init.value).toBe('Texto histórico repetido');
  expect(dependency.source.value).toBe('Texto histórico repetido');
  expect(fn.body.body[0].directive).toBe('Texto histórico repetido');
  const property = fn.body.body[1].argument.properties[0];
  expect(property.computed).toBe(true);
  expect(property.key.name).toBe(pool.declarations[0].id.name);
  expect(property.value.arguments[0].name).toBe(pool.declarations[0].id.name);
  const buildObject = new Function(code.replace(/^const /, 'const ')
    .replace(/import f from "Texto histórico repetido";/, 'const f = value => value;')
    .replace(/function run\(\)/, 'return function run()'));
  expect(buildObject()()).toEqual({ 'Texto histórico repetido': 'Texto histórico repetido' });
  expect(transform(source, 'index').code).not.toBe(source);
  expect(transform(source, 'useAppStore').code).not.toBe(source);
  expect(transform(source, 'vendor_react')).toBeNull();
  expect(transform(source, 'App', true)).toBeNull();
  expect(transform('let $$Q0;' + source)).toBeNull();
});

it('does not pool the special object prototype key or method names', () => {
  const source = 'const values = [{"__proto__": 1, "__proto__": 2}, {"method-key"(){}, "method-key"(){}}];';
  const result = transform(source);
  expect(result).toBeNull();
});

it('does not burn short pool names on unprofitable literals and avoids existing identifiers', () => {
  const singletons = Array.from({ length: 150 }, (_, i) => JSON.stringify('unique-' + i));
  const source = 'const $0=1;export const values=[' + [...singletons, ...Array(30).fill('"foo"')].join(',') + '];';
  const result = transform(source);
  expect(result.code.length).toBeLessThan(source.length);
  const pool = parseAst(result.code).body[0];
  expect(pool.declarations).toHaveLength(1);
  expect(pool.declarations[0].id.name).toHaveLength(2);
  expect(pool.declarations[0].id.name).not.toBe('$0');
});
