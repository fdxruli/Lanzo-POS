// Share repeated strings within first-party chunks required by the offline
// administrative shell. Preserve directives and module sources. Quoted object
// keys may use computed keys backed by the same value; this keeps observable
// property names intact while pooling repeated accessibility keys.
const OFFLINE_ADMIN_STRING_POOL_CHUNKS = new Set([
  'App', 'AssistantBot', 'CashCloseReceiptDialog', 'ErrorBoundary', 'GlobalToaster',
  'PosApplicationBootstrap', 'bot.worker', 'botReadService', 'customerCreditSyncHandler',
  'customerSyncHandler', 'databaseRuntime', 'devConsoleCapture', 'financialCanonicalV1',
  'financialIntentRecoveryCoordinator', 'incidentEventCenter', 'index', 'pharmacyComposition',
  'posSyncBootstrapAutoCoordinator', 'settingsAccessPolicy', 'useAppStore', 'useInventoryCatalogStore',
  'usePosCatalogStore'
]);

export function adminStringPool() {
  return {
    name: 'admin-string-pool',
    apply: 'build',
    renderChunk: {
      order: 'post',
      handler(code, chunk, options) {
        if (!OFFLINE_ADMIN_STRING_POOL_CHUNKS.has(chunk.name)
          || options.sourcemap || code.includes('$$Q')) return null;
        const groups = new Map();
        function visit(node, parent) {
          if (!node?.type) return;
          if (node.type === 'Literal' && typeof node.value === 'string'
            && node.value.length >= 3 && (
              (parent.type === 'Property' && parent.value === node)
              || (parent.type === 'Property' && parent.key === node && !parent.computed
                && !parent.method && node.value !== '__proto__')
              || (parent.type === 'CallExpression' && parent.callee !== node)
              || parent.type === 'ArrayExpression'
              // Terser puts constants first. Require punctuation so return"x" cannot become return$0.
              || (parent.type === 'BinaryExpression' && parent.left === node
                && '(![,:;=?&|>'.includes(code[node.start - 1])
                && (parent.operator === '===' || parent.operator === '!=='))
            )) {
            const literal = code.slice(node.start, node.end);
            if (!groups.has(literal)) groups.set(literal, []);
            groups.get(literal).push({
              node,
              computedPropertyKey: parent.type === 'Property' && parent.key === node && !parent.computed,
            });
          }
          for (const child of Object.values(node)) {
            if (Array.isArray(child)) child.forEach(item => visit(item, node));
            else if (child && typeof child === 'object') visit(child, node);
          }
        }
        visit(this.parse(code));
        const declarations = [];
        const edits = [];
        let nextNameIndex = 0;
        let name = null;
        // Give the shortest names to the most repeated values, and don't consume
        // a name for a singleton or a replacement that increases output size.
        for (const [literal, uses] of [...groups].sort((a, b) => b[1].length - a[1].length)) {
          const nodes = uses.map(({ node }) => node);
          if (nodes.length < 2) continue;
          if (name === null) {
            do {
              name = '$' + (nextNameIndex++).toString(36);
            } while (code.includes(name));
          }
          const declaration = name + '=' + literal;
          const savings = uses.reduce((total, { node, computedPropertyKey }) => (
            total + node.end - node.start - name.length - (computedPropertyKey ? 2 : 0)
          ), 0);
          if (savings <= declaration.length + 1) continue;
          declarations.push(declaration);
          for (const { node, computedPropertyKey } of uses) edits.push({
            start: node.start,
            end: node.end,
            replacement: computedPropertyKey ? `[${name}]` : name,
          });
          name = null;
        }
        if (!edits.length) return null;
        const parts = ['const ', declarations.join(','), ';'];
        let offset = 0;
        for (const { start, end, replacement } of edits.sort((a, b) => a.start - b.start)) {
          parts.push(code.slice(offset, start), replacement);
          offset = end;
        }
        return { code: parts.join('') + code.slice(offset), map: null };
      }
    }
  };
}
