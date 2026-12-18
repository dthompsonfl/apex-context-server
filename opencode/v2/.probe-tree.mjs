import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { Parser, Language } = await import('web-tree-sitter');
await Parser.init({ locateFile: () => require.resolve('web-tree-sitter/tree-sitter.wasm') });
const dir = require.resolve('tree-sitter-wasms/package.json').replace(/package\.json$/, 'out');
const lang = await Language.load(dir + '/tree-sitter-tlaplus.wasm');
const parser = new Parser(); parser.setLanguage(lang);
const text = `---- MODULE T ----
EXTENDS Naturals
CONSTANTS N, c
ASSUME c <= N
VARIABLES x, y
Init == x = 0
Step(x) == [y |-> x + 1]
NoOp == Skip
Foo(a, b) == a + b
====`;
const tree = parser.parse(text);
const dump = (n, d = 0) => {
  if (n.type === 'ERROR' || n.isError) console.log('ERROR at', n.startPosition, n.text.slice(0,60));
  if (d < 4 || n.type === 'module' || n.type === 'operator_definition' || n.type === 'constant_declaration' || n.type === 'variable_declaration') {
    const fields = [];
    for (let i = 0; i < n.namedChildCount; i++) { const c = n.namedChild(i); fields.push(`${c.type}:${JSON.stringify(c.text.slice(0,40))}`); }
    console.log('  '.repeat(d) + n.type + ` [${n.startPosition.row+1}-${n.endPosition.row+1}]` + (fields.length ? ' ' + fields.join(' | ') : ''));
  }
  for (let i = 0; i < n.namedChildCount; i++) dump(n.namedChild(i), d + 1);
};
dump(tree.rootNode);
