import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { Parser, Language } = await import('web-tree-sitter');
await Parser.init({ locateFile: () => require.resolve('web-tree-sitter/tree-sitter.wasm') });
const lang = await Language.load('/tmp/tsrdl/package/tree-sitter-systemrdl.wasm');
const parser = new Parser(); parser.setLanguage(lang);
for (const text of ['component foo : bar { bit x; }\n', 'component foo : bar { signal x : logic; }\n', 'description "M" { component foo : bar { } }\n']) {
  const tree = parser.parse(text);
  console.log('TEXT', JSON.stringify(text), 'root', tree.rootNode.type, 'err', tree.rootNode.hasError);
  const types = new Set(); const walk = n => { types.add(n.type); for (let i=0;i<n.namedChildCount;i++) walk(n.namedChild(i)); }; walk(tree.rootNode);
  console.log([...types].join(','));
}
