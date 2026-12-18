import test from 'node:test';
import assert from 'node:assert/strict';
import { parse, prepareLanguages } from '../engine/parser.mjs';
import { treeSitterAvailable } from '../engine/tree-sitter.mjs';

test('tree-sitter extracts declarations across languages and keeps provenance', async () => {
    const samples = {
        'a.py': 'class Greeter:\n    def hello(self, name):\n        return name\n\ndef top(value):\n    return value\n',
        'a.rs': 'pub struct Item { value: i32 }\nimpl Item {\n  pub fn new(value: i32) -> Self { Self { value } }\n}\nfn main() {}\n',
        'a.go': 'package main\n\ntype Item struct { Value int }\n\nfunc (i Item) Get() int { return i.Value }\nfunc main() {}\n',
        'a.c': 'int add(int a, int b) { return a + b; }\nstruct Point { int x; int y; };\nint main(void) { return 0; }\n',
        'a.java': 'class Demo {\n  int add(int a, int b) { return a + b; }\n}\n',
        'a.rb': 'class Demo\n  def hello(name)\n    name\n  end\nend\n',
    };
    const prepared = await prepareLanguages(Object.keys(samples));
    assert.equal(prepared.failed.length, 0, JSON.stringify(prepared.failed));
    for (const [file, text] of Object.entries(samples)) {
        const parsed = parse(file, text);
        assert.match(parsed.parser, /^tree-sitter-/, `${file}: ${parsed.parser}`);
        assert.ok(parsed.chunks.length > 0, file);
        assert.ok(parsed.chunks.every(c => c.start >= 1 && c.end >= c.start), file);
    }
    assert.ok(parse('a.py', samples['a.py']).symbols.some(s => s.name === 'top'));
    assert.ok(parse('a.java', samples['a.java']).symbols.some(s => s.qualified === 'Demo.add'));
});

test('TLA+ and SystemRDL grammars load and extract declarations', async () => {
    const samples = {
        'a.tla': '---- MODULE T ----\nEXTENDING Naturals\nFibs == {f | f \\in Nat}\n====',
        'a.rdl': 'description "M" {\n  component c : bit[3];\n}\n',
    };
    const prepared = await prepareLanguages(Object.keys(samples));
    assert.equal(prepared.failed.length, 0, JSON.stringify(prepared.failed));
    for (const [file, text] of Object.entries(samples)) {
        const parsed = parse(file, text);
        assert.match(parsed.parser, /^tree-sitter-/, `${file}: ${parsed.parser}`);
        assert.ok(parsed.symbols.length > 0, `${file}: ${JSON.stringify(parsed.symbols.slice(0, 5))}`);
    }
    assert.ok(parse('a.tla', samples['a.tla']).symbols.some(s => s.name === 'T' || s.name === 'Fibs'));
});

test('a missing grammar or unsupported extension falls back without failing', () => {
    assert.equal(treeSitterAvailable('file.unknown'), false);
    const parsed = parse('file.unknown', 'plain text content');
    assert.equal(parsed.parser, 'text-fallback');
    assert.ok(parsed.chunks.length > 0);
});

test('markdown sectioning is unchanged by the tree-sitter layer', () => {
    const parsed = parse('README.md', '# Top\nintro\n## Usage\nuse it\n');
    const starts = parsed.chunks.map(chunk => chunk.start);
    assert.ok(starts.includes(1), JSON.stringify(starts));
    assert.ok(starts.includes(3), JSON.stringify(starts));
});
