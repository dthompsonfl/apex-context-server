import { sha, redact } from './policy.mjs';
const boundedInt = (v, f, min, max) => { const n = v === undefined ? f : Number(v); if (!Number.isInteger(n) || n < min || n > max)
    throw new Error(`Invalid bounded integer (${min}-${max})`); return n; };
function loopback(value) { const u = new URL(value); if (u.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(u.hostname) || u.username || u.password || u.search || u.hash)
    throw new Error('Inference URL must be an explicit HTTP loopback URL'); return u.toString(); }
export function configFromEnv(env = process.env) {
    const excludes = (env.APEX_V2_EXCLUDE ?? '').split(',').map(s => s.trim()).filter(Boolean);
    for (const x of excludes)
        if (x.startsWith('/') || x.includes('\\') || x.split('/').some(p => !p || p === '.' || p === '..'))
            throw new Error('Invalid exclusion prefix');
    const cfg = { excludes: [...new Set(excludes)].sort(), pollMs: boundedInt(env.APEX_V2_POLL_MS, 15000, 1000, 120000), auto: env.APEX_V2_AUTO !== '0', semantic: env.APEX_V2_SEMANTIC !== '0', embed: null, rerank: null,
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
        if (!['ollama', 'openai'].includes(api))
            throw new Error('Embedding API must be ollama or openai');
        cfg.embed = { api, url: loopback(env.APEX_V2_EMBED_URL ?? (api === 'openai' ? 'http://127.0.0.1:11434/v1/embeddings' : 'http://127.0.0.1:11434/api/embed')), model: env.APEX_V2_EMBED_MODEL, revision: env.APEX_V2_EMBED_REVISION, dimension: boundedInt(env.APEX_V2_EMBED_DIM, 0, 1, 4096), queryPrefix: env.APEX_V2_QUERY_PREFIX ?? '', docPrefix: env.APEX_V2_DOC_PREFIX ?? '', batch: boundedInt(env.APEX_V2_BATCH, 16, 1, 128), maxVectors: boundedInt(env.APEX_V2_MAX_VECTORS, 10000, 1, 50000) };
        for (const value of [cfg.embed.model, cfg.embed.revision, cfg.embed.queryPrefix, cfg.embed.docPrefix])
            if (value.length > 2048)
                throw new Error('Embedding model metadata or prefix exceeds limit');
        cfg.embed.profile = sha(JSON.stringify({ ...cfg.embed, batch: undefined, maxVectors: undefined }));
    }
    if (env.APEX_V2_RERANK_URL) {
        if (!env.APEX_V2_RERANK_MODEL)
            throw new Error('Reranker model required');
        cfg.rerank = { url: loopback(env.APEX_V2_RERANK_URL), model: env.APEX_V2_RERANK_MODEL };
        if (cfg.rerank.model.length > 512)
            throw new Error('Reranker model exceeds limit');
    }
    return cfg;
}
async function post(url, body, signal) {
    const res = await fetch(url, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.any([AbortSignal.timeout(30000), ...(signal ? [signal] : [])]) });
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
export function encodeVector(value, dim) { if (!Array.isArray(value) || value.length !== dim || value.some(x => typeof x !== 'number' || !Number.isFinite(x)))
    throw new Error('Invalid embedding dimension or values'); const norm = Math.hypot(...value); if (!Number.isFinite(norm) || norm === 0)
    throw new Error('Zero/invalid vector'); const b = Buffer.alloc(dim * 4); for (let i = 0; i < dim; i++)
    b.writeFloatLE(value[i] / norm, i * 4); return b; }
export function cosine(a, b) { if (a.length !== b.length)
    throw new Error('Vector profile mismatch'); const x = Buffer.from(a.buffer, a.byteOffset, a.byteLength), y = Buffer.from(b.buffer, b.byteOffset, b.byteLength); let score = 0; for (let i = 0; i < x.length; i += 4)
    score += x.readFloatLE(i) * y.readFloatLE(i); return score; }
export async function embed(cfg, inputs, signal) {
    const body = cfg.api === 'ollama' ? { model: cfg.model, input: inputs, truncate: false } : { model: cfg.model, input: inputs, encoding_format: 'float' };
    const response = await post(cfg.url, body, signal);
    let result;
    if (cfg.api === 'ollama')
        result = response.embeddings;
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
    const res = await post(cfg.url, { model: cfg.model, query: redact(query), documents: docs.map(redact), top_n: docs.length }, signal);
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
