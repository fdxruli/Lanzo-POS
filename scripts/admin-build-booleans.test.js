// @vitest-environment node
import { expect, it } from 'vitest';
import { loadConfigFromFile } from 'vite';
import { minify } from 'terser';

it('preserves boolean types and strict comparisons in minified POS exports', async () => {
  const { config } = await loadConfigFromFile({ command: 'build', mode: 'production' }, 'vite.config.js');
  expect(config.build.minify).toBe('terser');
  const { code } = await minify(`
    export function flags(value) {
      return { enabled: true, disabled: false, yes: value === true, no: value === false };
    }
  `, config.build.terserOptions);
  const { flags } = await import(/* @vite-ignore */ 'data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
  for (const value of [true, false, 1, 0, '1', '0', null, undefined]) {
    expect(flags(value)).toStrictEqual({ enabled: true, disabled: false, yes: value === true, no: value === false });
  }
});
