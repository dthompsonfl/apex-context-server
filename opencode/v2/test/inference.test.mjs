import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { configFromEnv, embed, probeInferenceDevice } from '../engine/inference.mjs';
import { ALLOWED_SETTINGS, publicSettings } from '../engine/settings.mjs';

const base = { APEX_V2_EMBED_MODEL: 'fake-embed', APEX_V2_EMBED_REVISION: 'rev1', APEX_V2_EMBED_DIM: '2' };

async function fakeServer(t, handler) {
    const calls = [];
    const srv = createServer(async (req, res) => {
        let data = '';
        for await (const chunk of req)
            data += chunk;
        const body = data ? JSON.parse(data) : null;
        calls.push({ url: req.url, body });
        await handler(req, res, body, calls.length);
    });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    t.after(() => new Promise(r => { srv.closeAllConnections?.(); srv.close(r); }));
    return { calls, url: `http://127.0.0.1:${srv.address().port}` };
}

function embedReply(res, count = 1) {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ embeddings: Array.from({ length: count }, () => [1, 0]) }));
}

test('inference device, timeout, fallback and keep-alive defaults and bounds', () => {
    const cfg = configFromEnv({});
    assert.deepEqual(cfg.inference, { device: 'auto', timeoutMs: 30000, fallback: 'cpu', keepAlive: null });
    assert.throws(() => configFromEnv({ APEX_V2_INFER_DEVICE: 'tpu' }), /auto, gpu or cpu/);
    assert.throws(() => configFromEnv({ APEX_V2_INFER_TIMEOUT_MS: '1000' }), /bounded integer/);
    assert.throws(() => configFromEnv({ APEX_V2_INFER_FALLBACK: 'gpu' }), /cpu or off/);
    assert.throws(() => configFromEnv({ APEX_V2_INFER_KEEP_ALIVE: 'forever' }), /keep-alive/);
    assert.equal(configFromEnv({ APEX_V2_INFER_KEEP_ALIVE: '5m' }).inference.keepAlive, '5m');
    for (const key of ['APEX_V2_INFER_DEVICE', 'APEX_V2_INFER_TIMEOUT_MS', 'APEX_V2_INFER_FALLBACK', 'APEX_V2_INFER_KEEP_ALIVE'])
        assert.ok(ALLOWED_SETTINGS.has(key), key);
});

test('device policy applies to Ollama embeddings only and is not part of the vector profile', () => {
    assert.throws(() => configFromEnv({ ...base, APEX_V2_EMBED_API: 'openai', APEX_V2_INFER_DEVICE: 'gpu' }), /only to the ollama/);
    const auto = configFromEnv(base);
    const gpu = configFromEnv({ ...base, APEX_V2_INFER_DEVICE: 'gpu', APEX_V2_INFER_KEEP_ALIVE: '5m', APEX_V2_INFER_TIMEOUT_MS: '60000', APEX_V2_BATCH: '64' });
    const cpu = configFromEnv({ ...base, APEX_V2_INFER_DEVICE: 'cpu', APEX_V2_INFER_FALLBACK: 'off' });
    assert.equal(gpu.embed.device, 'gpu');
    assert.equal(gpu.embed.keepAlive, '5m');
    assert.equal(gpu.embed.timeoutMs, 60000);
    assert.equal(cpu.embed.device, 'cpu');
    assert.equal(cpu.embed.fallback, 'off');
    // Serving policy must never invalidate already-computed vectors.
    assert.equal(auto.embed.profile, gpu.embed.profile);
    assert.equal(auto.embed.profile, cpu.embed.profile);
    assert.notEqual(auto.embed.profile, configFromEnv({ ...base, APEX_V2_EMBED_REVISION: 'rev2' }).embed.profile);
    const snapshot = publicSettings(gpu);
    assert.equal(snapshot.inference.device, 'gpu');
    assert.equal(snapshot.inference.timeoutMs, 60000);
    assert.equal(snapshot.inference.keepAlive, '5m');
});

test('Ollama request bodies carry num_gpu, keep_alive and omit options in auto mode', async (t) => {
    const fake = await fakeServer(t, (_req, res) => embedReply(res));
    const call = (extra = {}) => embed(configFromEnv({ ...base, APEX_V2_EMBED_URL: `${fake.url}/api/embed`, ...extra }).embed, ['hello'], undefined);
    await call();
    await call({ APEX_V2_INFER_DEVICE: 'gpu', APEX_V2_INFER_KEEP_ALIVE: '5m' });
    await call({ APEX_V2_INFER_DEVICE: 'cpu' });
    assert.equal(fake.calls[0].body.options, undefined);
    assert.equal(fake.calls[0].body.keep_alive, undefined);
    assert.deepEqual(fake.calls[1].body.options, { num_gpu: 999 });
    assert.equal(fake.calls[1].body.keep_alive, '5m');
    assert.deepEqual(fake.calls[2].body.options, { num_gpu: 0 });
});

test('TEI embeddings use the inputs shape and accept array or wrapped responses', async (t) => {
    let wrapped = false;
    const fake = await fakeServer(t, (_req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(wrapped ? { embeddings: [[1, 0], [0, 1]] } : [[1, 0], [0, 1]]));
    });
    const cfg = configFromEnv({ ...base, APEX_V2_EMBED_API: 'tei', APEX_V2_EMBED_URL: `${fake.url}/embed` }).embed;
    const vectors = await embed(cfg, ['alpha', 'beta']);
    assert.deepEqual(fake.calls[0].body, { inputs: ['alpha', 'beta'] });
    assert.equal(vectors[0].readFloatLE(0), 1);
    assert.equal(vectors[1].readFloatLE(4), 1);
    wrapped = true;
    const second = await embed(cfg, ['alpha', 'beta']);
    assert.equal(second.length, 2);
});

test('a 5xx GPU failure retries exactly once on CPU and reports the fallback', async (t) => {
    const fake = await fakeServer(t, (_req, res, _body, n) => n === 1 ? (res.statusCode = 503, res.end('{}')) : embedReply(res));
    const events = [];
    const cfg = configFromEnv({ ...base, APEX_V2_EMBED_URL: `${fake.url}/api/embed`, APEX_V2_INFER_DEVICE: 'gpu' }).embed;
    const vectors = await embed(cfg, ['hello'], undefined, e => events.push(e));
    assert.equal(vectors.length, 1);
    assert.equal(fake.calls.length, 2);
    assert.deepEqual(fake.calls[0].body.options, { num_gpu: 999 });
    assert.deepEqual(fake.calls[1].body.options, { num_gpu: 0 });
    assert.deepEqual(events, [{ type: 'device-fallback', device: 'cpu', reason: 'Local inference HTTP 503' }]);
});

test('a timed-out GPU request retries once on CPU', async (t) => {
    const fake = await fakeServer(t, async (_req, res, _body, n) => {
        if (n === 1)
            await new Promise(r => setTimeout(r, 300));
        embedReply(res);
    });
    const cfg = { ...configFromEnv({ ...base, APEX_V2_EMBED_URL: `${fake.url}/api/embed`, APEX_V2_INFER_DEVICE: 'gpu' }).embed, timeoutMs: 50 };
    const events = [];
    const vectors = await embed(cfg, ['hello'], undefined, e => events.push(e));
    assert.equal(vectors.length, 1);
    assert.equal(fake.calls.length, 2);
    assert.deepEqual(fake.calls[1].body.options, { num_gpu: 0 });
    assert.equal(events[0]?.type, 'device-fallback');
});

test('fallback never retries client errors, disabled fallback or an operator abort', async (t) => {
    const fake = await fakeServer(t, (_req, res) => { res.statusCode = 400; res.end('{}'); });
    const cfg = configFromEnv({ ...base, APEX_V2_EMBED_URL: `${fake.url}/api/embed`, APEX_V2_INFER_DEVICE: 'gpu' }).embed;
    await assert.rejects(embed(cfg, ['hello']), /HTTP 400/);
    assert.equal(fake.calls.length, 1);
    const off = { ...cfg, fallback: 'off' };
    await assert.rejects(embed(off, ['hello']), /HTTP 400/);
    assert.equal(fake.calls.length, 2);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(embed(cfg, ['hello'], controller.signal));
    assert.equal(fake.calls.length, 2);
});

test('probeInferenceDevice classifies full, partial and CPU offload from size_vram', async (t) => {
    let models = [
        { name: 'full', size: 100, size_vram: 100 },
        { name: 'partial', size: 100, size_vram: 40 },
        { name: 'cpu', size: 100, size_vram: 0 },
    ];
    const fake = await fakeServer(t, (_req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ models }));
    });
    let probe = await probeInferenceDevice(`${fake.url}/api/embed`);
    assert.equal(probe.device, 'mixed');
    assert.deepEqual(probe.models.map(m => m.device), ['gpu', 'partial', 'cpu']);
    assert.equal(fake.calls[0].url, '/api/ps');
    models = [{ name: 'full', size: 100, size_vram: 100 }];
    assert.equal((await probeInferenceDevice(fake.url)).device, 'gpu');
    models = [];
    assert.equal((await probeInferenceDevice(fake.url)).device, 'none');
    models = [{ name: 'cpu', size: 100, size_vram: 0 }];
    assert.equal((await probeInferenceDevice(fake.url)).device, 'cpu');
    const bad = await fakeServer(t, (_req, res) => { res.end('{"unexpected":true}'); });
    await assert.rejects(probeInferenceDevice(bad.url), /Unexpected inference status/);
});
