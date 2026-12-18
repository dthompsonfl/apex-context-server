import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { Parser, Language } = await import('web-tree-sitter');
await Parser.init({ locateFile: () => require.resolve('web-tree-sitter/tree-sitter.wasm') });
const dir = require.resolve('tree-sitter-wasms/package.json').replace(/package\.json$/, 'out');
const lang = await Language.load(dir + '/tree-sitter-tlaplus.wasm');
const parser = new Parser(); parser.setLanguage(lang);
const text = `---- MODULE T ----
EXTENDS Naturals, Sequences
CONSTANTS N, c
ASSUME c <= N
VARIABLES x, y
\* comment
Init == x = 0
Step(x) == [y |-> x + 1]
NoOp == Skip
Foo(a, b) == a + b
Rec == [a |-> 1, b |-> 2]
SetOp(S) == {n in S : n > 0}
Choice == IF x > 0 THEN 1 ELSE 2
CaseOp == CASE x > 0 -> 1 [] OTHER -> 2
LetOp == LET y == x + 1 IN y
InstInst == INSTANCE M WITH a <- x
DEFINE D == a + b
====`;
const tree = parser.parse(text);
const dump = (n, d = 0) => {
  if (n.type === 'ERROR' || n.isError) console.log('ERROR line', n.startPosition.row+1, JSON.stringify(n.text.slice(0,140).replace(/\n/g,'⏎')));
  if (d < 10 || n.type === 'ERROR') console.log('  '.repeat(d) + n.type + ` [${n.startPosition.row+1}-${n.endPosition.row+1}]` + ' ' + JSON.stringify(n.text.slice(0,100).replace(/\n/g,'⏎')));
  for (let i = 0; i < n.namedChildCount; i++) dump(n.namedChild(i), d + 1);
};
dump(tree.rootNode);
