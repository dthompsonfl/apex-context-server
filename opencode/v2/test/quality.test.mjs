import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

test('synthetic retrieval smoke clears conservative quality thresholds (smoke gate, not a superiority claim)', () => {
    const bench = path.resolve(import.meta.dirname, '..', 'benchmark.mjs');
    const out = execFileSync(process.execPath, [bench], { encoding: 'utf8' });
    const r = JSON.parse(out);
    assert.equal(r.phase, 'ready');
    assert.ok(r.files >= 8);
    for (const mode of ['lexical', 'hybrid', 'auto']) {
        const row = r.results.find(x => x.mode === mode);
        assert.ok(row, mode);
        assert.ok(row.hit1 >= 0.8, `${mode} hit1=${row.hit1}`);
        assert.ok(row.hit5 >= 0.9, `${mode} hit5=${row.hit5}`);
        assert.ok(row.recall10 >= 0.9, `${mode} recall10=${row.recall10}`);
        assert.ok(row.ndcg10 >= 0.8, `${mode} ndcg10=${row.ndcg10}`);
    }
});