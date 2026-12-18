import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { Parser, Language } = await import('web-tree-sitter');
await Parser.init({ locateFile: () => require.resolve('web-tree-sitter/tree-sitter.wasm') });
const dir = require.resolve('tree-sitter-wasms/package.json').replace(/package\.json$/, 'out');
for (const [ext, name] of [['.tla','tlaplus'], ['.rdl','systemrdl']]) {
  const lang = await Language.load(dir + `/tree-sitter-${name}.wasm`);
  const parser = new Parser(); parser.setLanguage(lang);
  const samples = {
    tla: `---- MODULE T ----
EXTENDS Naturals, Sequences
CONSTANTS N, c
ASSUME c <= N
VARIABLES x, y
Init == x = 0
Step(x) == [y |-> x + 1]
NoOp == Skip
Foo(a, b) == a + b
====`,
    rdl: `description "M" {
  component root : root;
  component top : root {
    component counter : mod {
      bit [3] count;
      phase p = 0;
      event e;
      property p1 { e ! f }
    }
  }
}`
  };
  const tree = parser.parse(samples[name === 'tlaplus' ? 'tla' : 'rdl']);
  const types = new Map();
  const walk = (n, d) => {
    if (!types.has(n.type)) types.set(n.type, []);
    types.get(n.type).push({ t: d, text: n.text.slice(0, 100).replace(/\n/g, '⏎') });
    for (let i = 0; i < n.namedChildCount; i++) walk(n.namedChild(i), d + 1);
  };
  walk(tree.rootNode, 0);
  console.log('=====', name, 'root', tree.rootNode.type, 'ERROR?', tree.rootNode.toString().includes('ERROR'));
  for (const [k, v] of [...types].sort()) console.log(k.padEnd(40), v.length, 'e.g.', JSON.stringify(v[0].text));
}
