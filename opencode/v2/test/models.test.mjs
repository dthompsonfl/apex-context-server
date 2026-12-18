import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { configFromEnv, modelReadiness } from '../engine/inference.mjs';

const base = {
    APEX_V2_EMBED_MODEL: 'nomic-embed-text',
    APEX_V2_EMBED_REVISION: 'rev1',
    APEX_V2_EMBED_DIM: '768',
};

async function listingServer(t, models) {
    const srv = createServer((req, res) => {
        if (req.url === '/api/tags') {
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({ models: models.map(name => ({ name, size: '1 MB' })) }));
            return;
        }
        if (req.url === '/v1/models') {
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({ object: 'list', data: models.map(id => ({ id })) }));
            return;
        }
        res.statusCode = 404;
        res.end('{}');
    });
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { srv.closeAllConnections?.(); srv.close(resolve); }));
    return `http://127.0.0.1:${srv.address().port}`;
}

test('model readiness reports lexical-only when no inference is configured', async () => {
    const r = await modelReadiness(configFromEnv({}));
    assert.equal(r.configured, false);
    assert.equal(r.ready, true);
    assert.equal(r.mode, 'lexical');
    assert.deepEqual(r.checks, []);
    assert.deepEqual(r.commands, []);
    assert.match(r.note, /without models or a GPU/i);
});

test('model readiness accepts a listed embedding model and the :latest alias', async t => {
    const url = await listingServer(t, ['nomic-embed-text:latest']);
    const cfg = configFromEnv({ ...base, APEX_V2_EMBED_URL: `${url}/api/embed` });
    const r = await modelReadiness(cfg);
    assert.equal(r.configured, true);
    assert.equal(r.ready, true);
    assert.equal(r.mode, 'dense');
    assert.equal(r.checks[0].present, true);
    assert.equal(r.checks[0].reachable, true);
    assert.equal(r.checks[0].dimensionReady, true);
    assert.deepEqual(r.commands, []);
    assert.deepEqual(r.missing, []);
});

test('model readiness names a missing embedding model and gives a pull command', async t => {
    const url = await listingServer(t, ['other-model']);
    const cfg = configFromEnv({ ...base, APEX_V2_EMBED_MODEL: 'missing-embed', APEX_V2_EMBED_URL: `${url}/api/embed` });
    const r = await modelReadiness(cfg);
    assert.equal(r.ready, false);
    assert.equal(r.checks[0].present, false);
    assert.equal(r.checks[0].reachable, true);
    assert.equal(r.missing.length, 1);
    assert.equal(r.missing[0].model, 'missing-embed');
    assert.ok(r.commands.includes('ollama pull missing-embed'));
    assert.match(r.note, /missing or the local endpoint is unreachable/i);
});

test('model readiness reports an unreachable endpoint and still gives the command', async () => {
    const cfg = configFromEnv({ ...base, APEX_V2_EMBED_URL: 'http://127.0.0.1:1/api/embed' });
    const r = await modelReadiness(cfg, { signal: AbortSignal.timeout(3000) });
    assert.equal(r.ready, false);
    assert.equal(r.checks[0].reachable, false);
    assert.equal(r.checks[0].present, false);
    assert.ok(r.commands.includes('ollama pull nomic-embed-text'));
    assert.ok(r.missing[0].error);
});

test('model readiness checks a missing reranker as well as the embedding model', async t => {
    const url = await listingServer(t, ['nomic-embed-text']);
    const cfg = configFromEnv({
        ...base,
        APEX_V2_EMBED_URL: `${url}/api/embed`,
        APEX_V2_RERANK_URL: `${url}/rerank`,
        APEX_V2_RERANK_MODEL: 'missing-rerank',
    });
    const r = await modelReadiness(cfg);
    assert.equal(r.ready, false);
    assert.equal(r.mode, 'dense+rerank');
    assert.equal(r.checks.length, 2);
    assert.equal(r.checks[0].present, true);
    assert.equal(r.checks[1].present, false);
    assert.equal(r.missing[0].model, 'missing-rerank');
    assert.equal(r.commands.length, 1);
    assert.ok(r.commands.some(c => c.includes('missing-rerank')));
});