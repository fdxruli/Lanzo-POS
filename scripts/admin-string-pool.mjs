// Share repeated string values within the large administrative entry chunk.
// Work on Rollup nodes, never keys, directives, import paths or template text.
export function adminStringPool() {
  return {
    name: 'admin-string-pool',
    apply: 'build',
    renderChunk: {
      order: 'post',
      handler(code, chunk, options) {
        if (chunk.name !== 'App' || options.sourcemap || code.includes('$$Q')) return null;
        const groups = new Map();
        function visit(node, parent) {
          if (!node?.type) return;
          if (node.type === 'Literal' && typeof node.value === 'string'
            && node.value.length >= 6 && (
              (parent.type === 'Property' && parent.value === node)
              || (parent.type === 'CallExpression' && parent.callee !== node)
              || parent.type === 'ArrayExpression'
            )) {
            const literal = code.slice(node.start, node.end);
            if (!groups.has(literal)) groups.set(literal, []);
            groups.get(literal).push(node);
          }
          for (const child of Object.values(node)) {
            if (Array.isArray(child)) child.forEach(item => visit(item, node));
            else if (child && typeof child === 'object') visit(child, node);
          }
        }
        visit(this.parse(code));
        const declarations = [];
        const edits = [];
        for (const [literal, nodes] of groups) {
          const name = '$$Q' + declarations.length.toString(36);
          const declaration = name + '=' + literal;
          if (nodes.length * (literal.length - name.length) <= declaration.length + 1) continue;
          declarations.push(declaration);
          for (const { start, end } of nodes) edits.push({ start, end, name });
        }
        if (!edits.length) return null;
        const parts = ['const ', declarations.join(','), ';'];
        let offset = 0;
        for (const { start, end, name } of edits.sort((a, b) => a.start - b.start)) {
          parts.push(code.slice(offset, start), name);
          offset = end;
        }
        return { code: parts.join('') + code.slice(offset), map: null };
      }
    }
  };
}
