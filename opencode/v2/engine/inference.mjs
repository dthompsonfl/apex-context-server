import { sha, redact } from './policy.mjs';
const boundedInt = (v, f, min, max) => { const n = v === undefined ? f : Number(v); if (!Number.isInteger(n) || n < min || n > max)
    throw new Error(`Invalid bounded integer (${min}-${max})`); return n; };
// Device policy is advisory: the local server still decides whether a GPU is
// usable. `auto` sends nothing and inherits the server's GPU/CPU scheduler.
const devicePolicy = value => { const v = value ?? 'auto'; if (!['auto', 'gpu', 'cpu'].includes(v))
    throw new Error('Inference device must be auto, gpu or cpu'); return v; };
const fallbackPolicy = value => { const v = value ?? 'cpu'; if (!['cpu', 'off'].includes(v))
    throw new Error('Inference fallback must be cpu or off'); return v; };
// Ollama keep_alive accepts a duration ("5m") or a number of seconds ("0").
const keepAlive = value => { if (value === undefined || value === '')
    return null; const v = String(value).trim(); if (!/^-?\d+(?:\.\d+)?(?:ns|us|µs|ms|s|m|h)?$/.test(v))
    throw new Error('Invalid inference keep-alive duration'); return v; };
const retryableInference = error => error?.name === 'TimeoutError' || /^Local inference HTTP 5\d\d$/.test(String(error?.message ?? ''));
function loopback(value) { const u = new URL(value); if (u.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(u.hostname) || u.username || u.password || u.search || u.hash)
    throw new Error('Inference URL must be an explicit HTTP loopback URL'); return u.toString(); }
export function configFromEnv(env = process.env) {
    // Only an explicit "0"/"false" disables a boolean; an unset or blank value keeps the default.
    const flag = (value, fallback) => value === undefined || value === '' ? fallback : !['0', 'false'].includes(String(value).toLowerCase());
    const excludes = (env.APEX_V2_EXCLUDE ?? '').split(',').map(s => s.trim()).filter(Boolean);
    for (const x of excludes)
        if (x.startsWith('/') || x.includes('\\') || x.split('/').some(p => !p || p === '.' || p === '..'))
            throw new Error('Invalid exclusion prefix');
    const inference = {
        device: devicePolicy(env.APEX_V2_INFER_DEVICE),
        timeoutMs: boundedInt(env.APEX_V2_INFER_TIMEOUT_MS, 30000, 5000, 300000),
        fallback: fallbackPolicy(env.APEX_V2_INFER_FALLBACK),
        keepAlive: keepAlive(env.APEX_V2_INFER_KEEP_ALIVE),
    };
    const cfg = { excludes: [...new Set(excludes)].sort(), pollMs: boundedInt(env.APEX_V2_POLL_MS, 15000, 1000, 120000), auto: flag(env.APEX_V2_AUTO, true), semantic: flag(env.APEX_V2_SEMANTIC, true), ann: flag(env.APEX_V2_ANN, true), cacheKeep: boundedInt(env.APEX_V2_CACHE_KEEP, 8, 1, 64), cacheMaxAgeDays: boundedInt(env.APEX_V2_CACHE_MAX_AGE_DAYS, 30, 1, 365), inference, embed: null, rerank: null,
        limits: {
            files: boundedInt(env.APEX_V2_MAX_FILES, 30000, 100, 200000),
            sourceBytes: boundedInt(env.APEX_V2_MAX_SOURCE_BYTES, 64 * 1024 * 1024, 1024 * 1024, 512 * 1024 * 1024),
            lines: boundedInt(env.APEX_V2_MAX_LINES, 250000, 10000, 5000000),
            chunks: boundedInt(env.APEX_V2_MAX_CHUNKS, 100000, 1000, 1000000),
        },
        semanticLimits: {
            files: boundedInt(env.APEX_V2_SEMANTIC_FILES, 1800, 100, 20000),
            bytes: boundedInt(env.APEX_V2_SEMANTIC_BYTES, 12 * 1024 * 1024, 1024 * 1024, 128 * 1024 * 1024),
            edges: boundedInt(env.APEX_V2_SEMANTIC_EDGES, 60000, 1000, 500000),
            visits: boundedInt(env.APEX_V2_SEMANTIC_VISITS, 900000, 10000, 10000000),
        } };
    if (env.APEX_V2_EMBED_MODEL) {
        if (!env.APEX_V2_EMBED_REVISION || !env.APEX_V2_EMBED_DIM)
            throw new Error('Embedding revision and dimensions are required');
        const api = env.APEX_V2_EMBED_API ?? 'ollama';
        if (!['ollama', 'openai', 'tei'].includes(api))
            throw new Error('Embedding API must be ollama, openai or tei');
        if (inference.device !== 'auto' && api !== 'ollama')
            throw new Error('Inference device policy applies only to the ollama embedding API');
        cfg.embed = { api, url: loopback(env.APEX_V2_EMBED_URL ?? (api === 'openai' ? 'http://127.0.0.1:11434/v1/embeddings' : api === 'tei' ? 'http://127.0.0.1:8080/embed' : 'http://127.0.0.1:11434/api/embed')), model: env.APEX_V2_EMBED_MODEL, revision: env.APEX_V2_EMBED_REVISION, dimension: boundedInt(env.APEX_V2_EMBED_DIM, 0, 1, 4096), queryPrefix: env.APEX_V2_QUERY_PREFIX ?? '', docPrefix: env.APEX_V2_DOC_PREFIX ?? '', batch: boundedInt(env.APEX_V2_BATCH, 16, 1, 128), maxVectors: boundedInt(env.APEX_V2_MAX_VECTORS, 10000, 1, 200000), device: api === 'ollama' ? inference.device : 'auto', keepAlive: api === 'ollama' ? inference.keepAlive : null, timeoutMs: inference.timeoutMs, fallback: inference.fallback };
        for (const value of [cfg.embed.model, cfg.embed.revision, cfg.embed.queryPrefix, cfg.embed.docPrefix])
            if (value.length > 2048)
                throw new Error('Embedding model metadata or prefix exceeds limit');
        // Device, keep-alive, timeout and fallback change how a request is served,
        // not what a vector means: excluding them keeps existing vectors valid.
        cfg.embed.profile = sha(JSON.stringify({ api: cfg.embed.api, url: cfg.embed.url, model: cfg.embed.model, revision: cfg.embed.revision, dimension: cfg.embed.dimension, queryPrefix: cfg.embed.queryPrefix, docPrefix: cfg.embed.docPrefix }));
    }
    if (env.APEX_V2_RERANK_URL) {
        if (!env.APEX_V2_RERANK_MODEL)
            throw new Error('Reranker model required');
        cfg.rerank = { url: loopback(env.APEX_V2_RERANK_URL), model: env.APEX_V2_RERANK_MODEL, timeoutMs: inference.timeoutMs };
        if (cfg.rerank.model.length > 512)
            throw new Error('Reranker model exceeds limit');
    }
    return cfg;
}
async function post(url, body, signal, timeoutMs = 30000) {
    // AbortSignal.timeout rejects with TimeoutError; a caller abort stays AbortError
    // so a bounded CPU retry can distinguish a slow request from an explicit cancel.
    const res = await fetch(url, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]) });
    if (!res.ok)
        throw new Error(`Local inference HTTP ${res.status}`);
    const reader = res.body?.getReader();
    if (!reader)
        throw new Error('Empty inference response');
    let n = 0;
    const parts = [];
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done)
                break;
            n += value.length;
            if (n > 16 * 1024 * 1024)
                throw new Error('Inference response too large');
            parts.push(Buffer.from(value));
        }
    }
    finally {
        await reader.cancel().catch(() => { });
    }
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
}
async function get(url, signal) {
    const res = await fetch(url, { method: 'GET', redirect: 'error', signal: AbortSignal.any([AbortSignal.timeout(15000), ...(signal ? [signal] : [])]) });
    if (!res.ok)
        throw new Error(`Local endpoint HTTP ${res.status}`);
    const reader = res.body?.getReader();
    if (!reader)
        throw new Error('Empty endpoint response');
    let n = 0;
    const parts = [];
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done)
                break;
            n += value.length;
            if (n > 4 * 1024 * 1024)
                throw new Error('Endpoint response too large');
            parts.push(Buffer.from(value));
        }
    }
    finally {
        await reader.cancel().catch(() => { });
    }
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
}
const modelName = item => typeof item?.name === 'string' ? item.name : typeof item?.model === 'string' ? item.model : typeof item?.id === 'string' ? item.id : null;
const modelSize = item => {
    // Ollama reports size in bytes; OpenAI-compatible listings usually omit it.
    // details.parameter_size is a label such as "0.6B", never treat it as bytes.
    const bytes = Number(item?.size);
    if (!Number.isFinite(bytes) || bytes <= 0)
        return undefined;
    const gb = bytes / 1024 ** 3;
    return gb >= 1 ? `${gb.toFixed(1)} GB on disk` : `${Math.round(bytes / 1024 ** 2)} MB on disk`;
};
/**
 * List models served by a local endpoint. Accepts a base URL such as
 * http://127.0.0.1:11434 or a full API URL, and tries the Ollama and
 * OpenAI-compatible listings. Never leaves the loopback interface.
 */
export async function listModels(baseUrl, signal) {
    const base = loopback(baseUrl).replace(/\/+$/, '');
    const trimmed = base.replace(/\/(?:api\/embed|api\/embeddings|api\/rerank|v1\/embeddings|v1\/rerank|v1\/models|api\/tags|v1|rerank)$/, '');
    const candidates = [...new Set([`${trimmed}/api/tags`, `${trimmed}/v1/models`])];
    const errors = [];
    for (const url of candidates) {
        try {
            const body = await get(url, signal);
            const items = Array.isArray(body?.models) ? body.models : Array.isArray(body?.data) ? body.data : null;
            if (!items)
                throw new Error('Unexpected model listing shape');
            const models = [];
            for (const item of items) {
                const name = modelName(item);
                if (name && name.length <= 2048 && !models.some(m => m.name === name))
                    models.push({ name, ...(modelSize(item) ? { size: modelSize(item) } : {}) });
            }
            if (models.length)
                return { source: url, models };
            errors.push(`${url}: no models`);
        }
        catch (error) {
            errors.push(`${url}: ${String(error?.message ?? error).slice(0, 120)}`);
        }
    }
    throw new Error(`No models found via ${candidates.join(' or ')} (${errors.join('; ')})`);
}
/**
 * Report which loaded models a local Ollama server is serving from GPU memory.
 * `size_vram` is the authoritative signal: zero means CPU, less than `size`
 * means partial offload. Other OpenAI-compatible servers do not expose this.
 */
export async function probeInferenceDevice(baseUrl, signal) {
    const base = loopback(baseUrl).replace(/\/+$/, '');
    const trimmed = base.replace(/\/(?:api\/(?:embed|embeddings|ps|tags)|v1(?:\/embeddings|\/models)?)$/, '');
    const url = `${trimmed}/api/ps`;
    const body = await get(url, signal);
    if (!Array.isArray(body?.models))
        throw new Error('Unexpected inference status response');
    const models = body.models.slice(0, 64).map(item => {
        const size = Number(item?.size) || 0, sizeVram = Number(item?.size_vram) || 0;
        return { name: String(item?.name ?? item?.model ?? 'unknown').slice(0, 256), device: sizeVram <= 0 ? 'cpu' : sizeVram >= size ? 'gpu' : 'partial', size, sizeVram };
    });
    const device = !models.length ? 'none' : models.every(m => m.device === 'gpu') ? 'gpu' : models.every(m => m.device === 'cpu') ? 'cpu' : 'mixed';
    return { url, device, models };
}
/**
 * Ask a local embedding endpoint for the output dimension of a model without
 * storing anything. Used by the TUI to fill the dimension field.
 */
const modelPresent = (configured, names) => names.some(name => name === configured || name === `${configured}:latest` || (configured.endsWith(':latest') && name === configured.slice(0, -7)));
const modelCommand = (api, model, url = '') => api === 'ollama' || /\/api\/rerank$/.test(url) || /:11434(?:\/|$)/.test(url)
    ? `ollama pull ${model}`
    : `Load or start the local server with model ${model} available at ${url || 'the configured loopback endpoint'}`;
/**
 * Report whether the configured embedding/reranker models are actually served by
 * the loopback endpoint, and give actionable download/load commands when they
 * are not. This is a readiness check, not an index operation: it never starts a
 * server, downloads weights, or changes the index.
 */
export async function modelReadiness(config, { signal } = {}) {
    const components = [];
    if (config.embed)
        components.push({ kind: 'embedding', ...config.embed });
    if (config.rerank)
        components.push({ kind: 'reranker', ...config.rerank, api: config.rerank.api ?? (/\/api\/rerank$/.test(config.rerank.url) || /:11434(?:\/|$)/.test(config.rerank.url) ? 'ollama' : 'openai') });
    if (!components.length)
        return { configured: false, ready: true, mode: 'lexical', checks: [], missing: [], commands: [], note: 'No embedding or reranker configured. Lexical, exact, literal, compiler-graph and hybrid search work without models or a GPU.' };
    const checks = [];
    for (const component of components) {
        const base = { kind: component.kind, model: component.model, url: component.url, revision: component.revision ?? null, dimension: component.dimension ?? null, api: component.api };
        try {
            const listing = await listModels(component.url, signal);
            const names = listing.models.map(m => m.name);
            const present = modelPresent(component.model, names);
            const match = listing.models.find(m => modelPresent(component.model, [m.name]));
            checks.push({ ...base, present, reachable: true, source: listing.source, size: match?.size, command: modelCommand(component.api, component.model, component.url), note: present ? 'Model is listed by the local endpoint.' : 'Model is not listed by the local endpoint. Load or pull it, or unset the inference setting.', dimensionReady: component.dimension > 0, revisionReady: !component.revision || component.api !== 'ollama' ? 'not-advertised' : 'set' });
        }
        catch (error) {
            checks.push({ ...base, present: false, reachable: false, source: null, size: null, command: modelCommand(component.api, component.model, component.url), error: String(error?.message ?? error).slice(0, 300), note: 'The local inference endpoint is not reachable. Start the server and load or pull the model, or unset the inference setting.', dimensionReady: component.dimension > 0, revisionReady: !component.revision || component.api !== 'ollama' ? 'not-advertised' : 'set' });
        }
    }
    const missing = checks.filter(c => !c.present);
    const commands = [...new Set(checks.filter(c => !c.present || !c.reachable).map(c => c.command).filter(Boolean))];
    const ready = checks.every(c => c.present && c.reachable);
    return {
        configured: true,
        ready,
        mode: config.embed && config.rerank ? 'dense+rerank' : config.embed ? 'dense' : 'rerank',
        checks,
        missing: missing.map(c => ({ kind: c.kind, model: c.model, url: c.url, reachable: c.reachable, error: c.error ?? null })),
        commands,
        note: ready
            ? 'Configured models are available on the local endpoint. Lexical and graph search remain available even if a model is later unavailable.'
            : 'One or more configured models are missing or the local endpoint is unreachable. Install/load the missing models or unset the inference settings; lexical/hybrid search still works without them. CPU fallback applies to inference requests, not to model availability.',
    };
}

export async function probeEmbedding({ url, api = 'ollama', model }, signal) {
    if (!model)
        throw new Error('Model is required to probe dimensions');
    if (!['ollama', 'openai'].includes(api))
        throw new Error('Embedding API must be ollama or openai');
    const endpoint = loopback(url);
    const body = api === 'ollama' ? { model, input: ['apex dimension probe'], truncate: false } : api === 'tei' ? { inputs: ['apex dimension probe'] } : { model, input: ['apex dimension probe'], encoding_format: 'float' };
    const response = await post(endpoint, body, signal);
    const vector = api === 'ollama' ? response?.embeddings?.[0] : api === 'tei' ? (Array.isArray(response) ? response[0] : response?.embeddings?.[0]) : Array.isArray(response?.data) ? [...response.data].sort((a, b) => a.index - b.index)[0]?.embedding : undefined;
    if (!Array.isArray(vector) || !vector.length || vector.length > 4096 || vector.some(x => typeof x !== 'number' || !Number.isFinite(x)))
        throw new Error('Endpoint returned an invalid embedding vector');
    return { dimension: vector.length };
}
export function encodeVector(value, dim) { if (!Array.isArray(value) || value.length !== dim || value.some(x => typeof x !== 'number' || !Number.isFinite(x)))
    throw new Error('Invalid embedding dimension or values'); const norm = Math.hypot(...value); if (!Number.isFinite(norm) || norm === 0)
    throw new Error('Zero/invalid vector'); const b = Buffer.alloc(dim * 4); for (let i = 0; i < dim; i++)
    b.writeFloatLE(value[i] / norm, i * 4); return b; }
export function cosine(a, b) { if (a.length !== b.length)
    throw new Error('Vector profile mismatch'); const x = Buffer.from(a.buffer, a.byteOffset, a.byteLength), y = Buffer.from(b.buffer, b.byteOffset, b.byteLength); let score = 0; for (let i = 0; i < x.length; i += 4)
    score += x.readFloatLE(i) * y.readFloatLE(i); return score; }
// A compact int8 sketch is a candidate filter only: it cuts dense-search I/O
// and memory by 4x, then the surviving candidates are rescored exactly.
export const SKETCH_SCALE = 127;
export function sketchVector(vector) {
    const count = vector.byteLength >>> 2, sketch = Buffer.alloc(count);
    for (let i = 0; i < count; i++) {
        const value = Math.max(-1, Math.min(1, vector.readFloatLE(i * 4)));
        sketch.writeInt8(Math.max(-SKETCH_SCALE, Math.min(SKETCH_SCALE, Math.round(value * SKETCH_SCALE))), i);
    }
    return sketch;
}
export function sketchCosine(a, b) {
    if (a.length !== b.length)
        throw new Error('Vector profile mismatch');
    const x = new Int8Array(a.buffer, a.byteOffset, a.byteLength), y = new Int8Array(b.buffer, b.byteOffset, b.byteLength);
    let score = 0;
    for (let i = 0; i < x.length; i++)
        score += x[i] * y[i];
    return score / (SKETCH_SCALE * SKETCH_SCALE);
}
export async function embed(cfg, inputs, signal, onEvent) {
    const ollama = cfg.api === 'ollama';
    const body = ollama ? { model: cfg.model, input: inputs, truncate: false } : cfg.api === 'tei' ? { inputs } : { model: cfg.model, input: inputs, encoding_format: 'float' };
    if (ollama) {
        // num_gpu is the number of layers to offload: 999 requests all of them,
        // 0 forces CPU. `auto` sends nothing and keeps the server's own choice.
        if (cfg.device && cfg.device !== 'auto')
            body.options = { num_gpu: cfg.device === 'cpu' ? 0 : 999 };
        if (cfg.keepAlive)
            body.keep_alive = cfg.keepAlive;
    }
    let response;
    try {
        response = await post(cfg.url, body, signal, cfg.timeoutMs);
    }
    catch (error) {
        // One bounded retry on CPU after a server-side failure or timeout. Never
        // retry an operator abort, a client error, or an already-CPU request.
        if (!(ollama && cfg.fallback === 'cpu' && cfg.device !== 'cpu' && !signal?.aborted && retryableInference(error)))
            throw error;
        try {
            onEvent?.({ type: 'device-fallback', device: 'cpu', reason: String(error?.message ?? error).slice(0, 120) });
        }
        catch { /* telemetry cannot break inference */ }
        response = await post(cfg.url, { ...body, options: { ...(body.options ?? {}), num_gpu: 0 } }, signal, cfg.timeoutMs);
    }
    let result;
    if (cfg.api === 'ollama')
        result = response.embeddings;
    else if (cfg.api === 'tei')
        result = Array.isArray(response) ? response : response?.embeddings;
    else if (Array.isArray(response.data)) {
        const sorted = [...response.data].sort((a, b) => a.index - b.index);
        if (sorted.some((x, i) => x.index !== i))
            throw new Error('Invalid embedding indexes');
        result = sorted.map(x => x.embedding);
    }
    if (!Array.isArray(result) || result.length !== inputs.length)
        throw new Error('Embedding count mismatch');
    return result.map(x => encodeVector(x, cfg.dimension));
}
export async function rerank(cfg, query, docs, signal) {
    // Reranker endpoints are API-agnostic; device selection stays server-side.
    const res = await post(cfg.url, { model: cfg.model, query: redact(query), documents: docs.map(redact), top_n: docs.length }, signal, cfg.timeoutMs);
    if (!Array.isArray(res.results) || res.results.length !== docs.length)
        throw new Error('Incomplete rerank results');
    const seen = new Set();
    for (const r of res.results) {
        if (!Number.isInteger(r.index) || r.index < 0 || r.index >= docs.length || seen.has(r.index) || typeof r.relevance_score !== 'number' || !Number.isFinite(r.relevance_score))
            throw new Error('Invalid rerank result');
        seen.add(r.index);
    }
    return [...res.results].sort((a, b) => b.relevance_score - a.relevance_score).map(r => r.index);
}
