import { createHash } from 'node:crypto';

// Recharts 3.8.1 inlines this closed group of stateless Babel helpers in
// dozens of ES modules. Only share the audited source, verbatim. If Babel
// changes its output, leave the module alone and let the PWA budget catch it.
const digest = 'd410e57ab4d5b4a4744367e844958068d60848e2a7c754a903814bd20ff5c55b';
const names = 'ownKeys, _objectSpread, _defineProperty, _toPropertyKey, _toPrimitive';
const moduleId = 'virtual:recharts-object-spread';

export function rechartsHelpersPlugin() {
  let helpers;
  return {
    name: 'recharts-shared-helpers',
    apply: 'build',
    enforce: 'pre',
    resolveId(id) {
      if (id === moduleId) return '\0' + moduleId;
    },
    load(id) {
      if (id === '\0' + moduleId) return helpers;
    },
    transform(code, id) {
      if (!id.includes('/node_modules/recharts/es6/')) return null;
      const block = code.match(/^function ownKeys\(.*\n(?:function .*\n){4}/m)?.[0];
      if (!block || createHash('sha256').update(block).digest('hex') !== digest) return null;
      helpers = block + `export { ${names} };`;
      // Preserve line numbers in the rest of the source.
      const sharedImport = `import { ${names} } from '${moduleId}';`;
      return {
        code: code.replace(block, sharedImport + '\n'.repeat(5)),
        map: null,
      };
    },
  };
}
