import baseConfig from './vite.config.js';

export default ({ command, mode }) => {
  const config = baseConfig({ command, mode });
  return {
    ...config,
    build: {
      ...config.build,
      minify: 'esbuild',
      outDir: 'dist-r12-qa',
      emptyOutDir: true,
      rollupOptions: {
        ...config.build.rollupOptions,
        input: {
          index: 'index.html',
          'r12-runtime-harness': 'scripts/qa/supplier-catalog/r12-runtime-harness.html'
        }
      }
    }
  };
};
