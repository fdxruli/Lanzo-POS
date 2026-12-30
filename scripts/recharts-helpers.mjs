import { createHash } from 'node:crypto';

// Recharts 3.8.1 repeats closed Babel helper groups in its ES modules.
// Share only exact sources. _extends memoizes the native assign or fallback
// through its own binding, so consumers must use a live ES import.
const groups = [
  {
    id: 'virtual:recharts-object-spread',
    names: 'ownKeys, _objectSpread, _defineProperty, _toPropertyKey, _toPrimitive',
    pattern: /^function ownKeys\(.*\n(?:function .*\n){4}/m,
    digest: 'd410e57ab4d5b4a4744367e844958068d60848e2a7c754a903814bd20ff5c55b'
  },
  {
    id: 'virtual:recharts-object-rest',
    names: '_objectWithoutProperties, _objectWithoutPropertiesLoose',
    pattern: /^function _objectWithoutProperties\(.*\nfunction _objectWithoutPropertiesLoose\(.*\n/m,
    digest: '1069f901cbad14d7808dfd7da979bf8a27df7b4e7e9e5e9065defb7ea9f4c876'
  },
  {
    id: 'virtual:recharts-extends',
    names: '_extends',
    pattern: /^function _extends\(.*\n/m,
    digest: 'e5634ec48a92041831dc504c3be8ce48bb193a8bb10420e79ee62f06d01b2ec6'
  }
];

export function rechartsHelpersPlugin() {
  const helpers = new Map();
  return {
    name: 'recharts-shared-helpers',
    apply: 'build',
    enforce: 'pre',
    resolveId(id) {
      if (groups.some(group => group.id === id)) return '\0' + id;
    },
    load(id) {
      return helpers.get(id);
    },
    transform(code, id) {
      if (!id.includes('/node_modules/recharts/es6/')) return null;
      let output = code;
      for (const group of groups) {
        const block = code.match(group.pattern)?.[0];
        if (!block || createHash('sha256').update(block).digest('hex') !== group.digest) continue;
        helpers.set('\0' + group.id, block + `export { ${group.names} };`);
        const sharedImport = `import { ${group.names} } from '${group.id}';`;
        output = output.replace(block, sharedImport + '\n'.repeat(block.split('\n').length - 1));
      }
      return output === code ? null : { code: output, map: null };
    },
  };
}
