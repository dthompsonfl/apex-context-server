import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { Parser, Language } = await import('web-tree-sitter');
await Parser.init({ locateFile: () => require.resolve('web-tree-sitter/tree-sitter.wasm') });
const lang = await Language.load('/tmp/tsrdl/package/tree-sitter-systemrdl.wasm');
const parser = new Parser(); parser.setLanguage(lang);
for (const text of [
 'component foo : bar { bit x; };\n',
 'description "M" { component foo : bar { bit x; }; };\n',
 'component foo : bar { signal x : logic; };\n',
 'component foo : bar { parameter N = 8; }\n',
]) {
  const tree = parser.parse(text);
  console.log('TEXT', JSON.stringify(text), 'root', tree.rootNode.type, 'err', tree.rootNode.hasError);
  const dump=(n,d=0)=>{ if(n.type==='ERROR'||n.isError) console.log(' '.repeat(d)+'ERROR', JSON.stringify(n.text.slice(0,100))); if(d<8) console.log(' '.repeat(d)+n.type, JSON.stringify(n.text.slice(0,80).replace(/\n/g,'⏎'))); for(let i=0;i<n.namedChildCount;i++) dump(n.namedChild(i),d+1); };
  dump(tree.rootNode);
}
