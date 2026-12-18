import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const pkg = require('tree-sitter-wasms/package.json');
console.log('wasms', pkg.version, 'licenses', pkg.license);
const { Parser, Language } = await import('web-tree-sitter');
await Parser.init({ locateFile: () => require.resolve('web-tree-sitter/tree-sitter.wasm') });
const dir = require.resolve('tree-sitter-wasms/package.json').replace(/package\.json$/, 'out');
console.log('dir', dir);
const lang = await Language.load(dir + '/tree-sitter-systemrdl.wasm');
const parser = new Parser(); parser.setLanguage(lang);
const text = `description "M" {
  component root : root;
  component top : root {
    component counter : mod {
      bit [3] count;
      parameter N = 8;
      phase p = 0;
      event e;
      property p1 { e ! f }
      signal sig : logic;
      port in : logic;
      enum E { A, B }
    }
  }
}`;
const tree = parser.parse(text);
const dump = (n, d = 0) => {
  if (n.type === 'ERROR' || n.isError) console.log('ERROR at line', n.startPosition.row+1, JSON.stringify(n.text.slice(0,160).replace(/\n/g,'⏎')));
  if (d < 14 || n.type === 'ERROR') console.log('  '.repeat(d) + n.type + ` [${n.startPosition.row+1}-${n.endPosition.row+1}]` + ' ' + JSON.stringify(n.text.slice(0,90).replace(/\n/g,'⏎')));
  for (let i = 0; i < n.namedChildCount; i++) dump(n.namedChild(i), d + 1);
};
dump(tree.rootNode);
