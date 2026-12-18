#!/usr/bin/env node
// Deterministic local embedding endpoint for Apex V2 benchmarks.
//
// This is a harness, not a semantic model: it maps tokens to fixed random
// unit vectors and sums them, so chunks sharing vocabulary are close and the
// rest of the pipeline (batching, int8 sketches, IVF, rescoring) is exercised
// with a stable, reproducible embedding. Run it as a child process and point
// APEX_V2_EMBED_URL at it; responses match the Ollama /api/embed shape that
// engine/inference.mjs already consumes.
//
//   node deterministic-embed-server.mjs --dim 256 --port 0
//   -> {"port": 43127, "dim": 256, "model": "apex-deterministic-v1"}
import { createServer } from 'node:http';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
    options: {
        dim: { type: 'string', default: process.env.APEX_DETERMINISTIC_EMBED_DIM ?? '256' },
        model: { type: 'string', default: process.env.APEX_DETERMINISTIC_EMBED_MODEL ?? 'apex-deterministic-v1' },
        host: { type: 'string', default: '127.0.0.1' },
    },
});
const DIM = Number(values.dim);
if (!Number.isInteger(DIM) || DIM < 2 || DIM > 4096)
    throw new Error('--dim must be an integer in 2..4096');
const MODEL = values.model;
const BUCKETS = 8192;

const STOP = new Set((
    'the a an to in of is for and how where what find does which this that its it be been '
    + 'return function const let var export import from string number boolean void async await '
    + 'new if else throw error input output value data item list array object get set test tests '
    + 'file code source module service index check process result results text item items '
    + 'do does not can will just only into over under between within without'
).split(/\s+/));

function hash64(text) {
    let h = 1779033703 ^ text.length;
    for (let i = 0; i < text.length; i++) {
        h = Math.imul(h ^ text.charCodeAt(i), 3432918353);
        h = (h << 13) | (h >>> 19);
    }
    h = Math.imul(h ^ (h >>> 16), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    return (h ^ (h >>> 16)) >>> 0;
}

function random(seed) {
    let state = seed >>> 0;
    return () => {
        state += 0x6d2b79f5;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const buckets = new Map();
function bucketVector(bucket) {
    const cached = buckets.get(bucket);
    if (cached)
        return cached;
    const next = random(hash64(`bucket:${bucket}`) || 1);
    const vector = Float32Array.from({ length: DIM }, () => next() * 2 - 1);
    let norm = 0;
    for (let i = 0; i < DIM; i++)
        norm += vector[i] * vector[i];
    norm = Math.sqrt(norm) || 1;
    for (let i = 0; i < DIM; i++)
        vector[i] /= norm;
    buckets.set(bucket, vector);
    return vector;
}

function tokens(text) {
    return String(text).toLowerCase()
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .match(/[\p{L}\p{N}]+/gu) ?? []
        .filter(word => word.length > 1 && !STOP.has(word));
}

const cache = new Map();
let stats = { batches: 0, texts: 0 };
function embedText(text) {
    const cached = cache.get(text);
    if (cached)
        return cached;
    const sum = new Float64Array(DIM);
    let count = 0;
    for (const token of tokens(text)) {
        const vector = bucketVector(hash64(token) % BUCKETS);
        for (let d = 0; d < DIM; d++)
            sum[d] += vector[d];
        count++;
    }
    let norm = 0;
    if (count) {
        for (let d = 0; d < DIM; d++)
            norm += sum[d] * sum[d];
        norm = Math.sqrt(norm);
    }
    const out = new Float32Array(DIM);
    if (!norm) {
        // Text with only stop words still needs a valid, deterministic vector.
        const next = random(hash64(text) || 1);
        for (let d = 0; d < DIM; d++)
            out[d] = next() * 2 - 1;
        norm = Math.hypot(...out);
    } else {
        for (let d = 0; d < DIM; d++)
            out[d] = sum[d] / norm;
    }
    cache.set(text, out);
    return out;
}

const server = createServer((req, res) => {
    let data = '';
    req.on('data', chunk => { data += chunk; });
    req.on('end', () => {
        try {
            if (req.method === 'GET' && (req.url === '/health' || req.url === '/')) {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ ok: true, model: MODEL, dim: DIM }));
                return;
            }
            if (req.method === 'GET' && req.url === '/stats') {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ ...stats, cachedTexts: cache.size, dim: DIM, model: MODEL }));
                return;
            }
            if (req.method !== 'POST' || !['/api/embed', '/v1/embeddings', '/embed'].includes(req.url)) {
                res.writeHead(404, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ error: 'not found' }));
                return;
            }
            const body = JSON.parse(data || '{}');
            const inputs = body.input ?? body.inputs ?? body.documents;
            if (!Array.isArray(inputs) || inputs.some(item => typeof item !== 'string')) {
                res.writeHead(400, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ error: 'input must be an array of strings' }));
                return;
            }
            if (inputs.length > 1024) {
                res.writeHead(413, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ error: 'batch too large' }));
                return;
            }
            const vectors = inputs.map(text => Array.from(embedText(text)));
            stats.batches++;
            stats.texts += inputs.length;
            res.writeHead(200, { 'content-type': 'application/json' });
            if (req.url === '/v1/embeddings')
                res.end(JSON.stringify({ data: vectors.map((embedding, index) => ({ index, embedding })) }));
            else
                res.end(JSON.stringify({ embeddings: vectors }));
        }
        catch (error) {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: String(error?.message ?? error) }));
        }
    });
});

server.listen(0, values.host, () => {
    const address = server.address();
    if (address === null)
        throw new Error('server did not start');
    if (typeof address === 'string') {
        process.stdout.write(JSON.stringify({ port: Number(address.split(':').pop()), dim: DIM, model: MODEL }) + '\n');
    }
    else {
        process.stdout.write(JSON.stringify({ port: address.port, dim: DIM, model: MODEL }) + '\n');
    }
});