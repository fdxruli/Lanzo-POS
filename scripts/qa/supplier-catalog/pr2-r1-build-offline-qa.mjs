import path from 'node:path';
import { build, loadConfigFromFile } from 'vite';

const { config } = await loadConfigFromFile({ command: 'build', mode: 'production' }, 'vite.config.js');
if (!config?.build?.rollupOptions?.input) throw new Error('PR2_R1_VITE_INPUT_MISSING');

const existingInput = config.build.rollupOptions.input;
const input = typeof existingInput === 'string'
  ? { app: existingInput }
  : Array.isArray(existingInput)
    ? Object.fromEntries(existingInput.map((value, index) => [`app${index}`, value]))
    : { ...existingInput };
input['r12-runtime-harness'] = path.resolve('scripts/qa/supplier-catalog/r12-runtime-harness.html');

await build({
  ...config,
  configFile: false,
  build: {
    ...config.build,
    outDir: 'dist-r12-qa',
    emptyOutDir: true,
    rollupOptions: { ...config.build.rollupOptions, input }
  }
});
