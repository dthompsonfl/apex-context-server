import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { listModels, probeEmbedding } from '../engine/inference.mjs';

async function endpoint(t, handler) {
    const srv = createServer(handler);
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    t.after(() => new Promise(r => srv.close(r)));
    return `http://127.0.0.1:${srv.address().port}`;
}

test('model discovery lists Ollama and OpenAI-compatible models from a base URL', async (t) => {
    const base = await endpoint(t, (req, res) => {
        res.setHeader('content-type', 'application/json');
        if (req.url === '/api/tags') {
            res.end(JSON.stringify({ models: [
                { name: 'qwen3-embedding:0.6b', size: 1024 ** 3 },
                { name: 'nomic-embed-text:latest' },
                { name: 'qwen3-embedding:0.6b' },
            ] }));
            return;
        }
        if (req.url === '/v1/models') {
            res.end(JSON.stringify({ object: 'list', data: [{ id: 'text-embedding-3-small' }] }));
            return;
        }
        res.statusCode = 404;
        res.end('{}');
    });
    const found = await listModels(`${base}/`);
    assert.equal(found.source, `${base}/api/tags`);
    assert.deepEqual(found.models.map(m => m.name), ['qwen3-embedding:0.6b', 'nomic-embed-text:latest']);
    assert.equal(found.models[0].size, '1.0 GB on disk');
    assert.equal(found.models[1].size, undefined, 'missing size must not be fabricated');
    // A full API URL is normalized back to the endpoint.
    const viaApi = await listModels(`${base}/api/embed`);
    assert.equal(viaApi.source, `${base}/api/tags`);
});

test('model discovery falls back to the OpenAI listing and rejects non-loopback URLs', async (t) => {
    const base = await endpoint(t, (req, res) => {
        res.setHeader('content-type', 'application/json');
        if (req.url === '/v1/models') {
            res.end(JSON.stringify({ object: 'list', data: [{ id: 'served-model' }] }));
            return;
        }
        res.statusCode = 404;
        res.end('{}');
    });
    const found = await listModels(base);
    assert.equal(found.source, `${base}/v1/models`);
    assert.deepEqual(found.models, [{ name: 'served-model' }]);
    await assert.rejects(listModels('http://example.com:11434'), /loopback/);
    await assert.rejects(listModels('https://127.0.0.1:11434'), /loopback/);
});

test('model discovery reports a readable error when nothing answers', async (t) => {
    const base = await endpoint(t, (_req, res) => { res.statusCode = 404; res.end('{}'); });
    await assert.rejects(listModels(base), /No models found/);
});

test('embedding dimension probe asks the endpoint and validates the vector', async (t) => {
    const base = await endpoint(t, async (req, res) => {
        let raw = '';
        for await (const part of req)
            raw += part;
        const body = JSON.parse(raw);
        res.setHeader('content-type', 'application/json');
        if (req.url === '/api/embed') {
            res.end(JSON.stringify({ embeddings: body.input.map((_s, i) => new Array(8).fill(0).map((_x, j) => (i + j + 1) / 10)) }));
            return;
        }
        if (req.url === '/v1/embeddings') {
            res.end(JSON.stringify({ data: body.input.map((_s, i) => ({ index: i, embedding: new Array(12).fill(0.5) })) }));
            return;
        }
        res.statusCode = 404;
        res.end('{}');
    });
    assert.deepEqual(await probeEmbedding({ url: `${base}/api/embed`, model: 'probe', api: 'ollama' }), { dimension: 8 });
    assert.deepEqual(await probeEmbedding({ url: `${base}/v1/embeddings`, model: 'probe', api: 'openai' }), { dimension: 12 });
    await assert.rejects(probeEmbedding({ url: 'http://example.com/api/embed', model: 'probe' }), /loopback/);
    await assert.rejects(probeEmbedding({ url: `${base}/api/embed` }), /Model is required/);
});
