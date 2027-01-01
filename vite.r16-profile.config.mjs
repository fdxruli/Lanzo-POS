import qa from './vite.r12-qa.config.mjs';

// Diagnostic build only. Light acceptance uses the uninstrumented R12 config.
export default env => {
  const config = qa(env);
  config.build.sourcemap = 'hidden';
  config.worker = { ...config.worker, plugins: () => [{
    name: 'supplier-worker-timing',
    enforce: 'pre',
    transform(source, id) {
      if (!id.endsWith('/supplierImport.worker.js')) return;
      return source.replace('const bytes = new TextEncoder().encode(JSON.stringify(message.records',
        'const startTime = performance.now(); const bytes = new TextEncoder().encode(JSON.stringify(message.records')
        .replace('const result = await sha256(bytes.buffer);',
          'const hashStart = performance.now(); const result = await sha256(bytes.buffer);')
        .replace('digest: result }', 'digest: result, serializationMs: hashStart - startTime, hashingMs: performance.now() - hashStart }');
    }
  }] };
  config.plugins = [...config.plugins, {
    name: 'supplier-diagnostic-timings',
    enforce: 'pre',
    transform(source, id) {
      const record = key => `if(window.supplierTimes) window.supplierTimes.${key} =
        (window.supplierTimes.${key} || 0) + performance.now() - stamp;`;
      if (id.endsWith('/supplierCatalogPolicy.js')) {
        return source.replace('const assertCurrent = () => {', '$& const stamp = performance.now();')
          .replace('    return snapshot;', record('authority') + ' return snapshot;');
      }
      if (id.endsWith('/supplierCatalogRepository.js')) {
        return source.replace('if (!pending.done) await Dexie.waitFor(pending.promise);',
          `if (!pending.done) { const stamp = performance.now(); await Dexie.waitFor(pending.promise); ${record('dexieWaitWall')} }`);
      }
      if (id.endsWith('/r12-runtime-harness.jsx')) {
        return "import { Profiler } from 'react';\n" + source
          .replace("'react-dom/client'", "'react-dom/profiling'")
          .replace('root.render(<SupplierCatalogPage', `root.render(<Profiler id="supplier" onRender={(_, phase, duration) => {
            if (window.supplierTimes) window.supplierTimes.reactRender = (window.supplierTimes.reactRender || 0) + duration;
          }}><SupplierCatalogPage`)
          .replace('moduleAssetUrls={moduleAssetUrls} />);', 'moduleAssetUrls={moduleAssetUrls} /></Profiler>);');
      }
    }
  }];
  return config;
};
