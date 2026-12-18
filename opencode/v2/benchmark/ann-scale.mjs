#!/usr/bin/env node
// Scale benchmark for the V2 dense index: IVF/int8 candidates + exact rescoring
// versus a full sketch scan, measured against a true full rescore of every vector.
//
// The corpus is synthetic but structured: N chunks over T topics, with queries
// drawn from topic vocabulary. Embeddings come from deterministic-embed-server.mjs
// (a local loopback HTTP endpoint), so runs are reproducible without a model.
//
// Usage:
//   node benchmark/ann-scale.mjs                       # 100k chunks, 64 queries
//   node benchmark/ann-scale.mjs --vectors 3000 --quick
//   node benchmark/ann-scale.mjs --vectors 100000 --probes 1,2,4,8,16,32 --out ann.json
//
// The dense index is capped at APEX_V2_MAX_VECTORS=200000; --vectors above that
// fails fast rather than silently degrading to lexical-only results.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { parseArgs } from 'node:util';
import { ApexIndex } from '../engine/index.mjs';
import { configFromEnv, encodeVector } from '../engine/inference.mjs';
import { sha } from '../engine/policy.mjs';

const { values } = parseArgs({
    options: {
        vectors: { type: 'string', default: process.env.ANN_BENCH_VECTORS ?? '100000' },
        queries: { type: 'string', default: process.env.ANN_BENCH_QUERIES ?? '64' },
        dim: { type: 'string', default: process.env.ANN_BENCH_DIM ?? '256' },
        topics: { type: 'string', default: process.env.ANN_BENCH_TOPICS ?? '256' },
        files: { type: 'string', default: process.env.ANN_BENCH_FILES ?? '2000' },
        probes: { type: 'string', default: '1,2,4,8,16,32' },
        hard: { type: 'string', default: '0.15' },
        seed: { type: 'string', default: 'ann-scale-v1' },
        out: { type: 'string' },
        keep: { type: 'boolean', default: false },
        quick: { type: 'boolean', default: false },
    },
});
const num = (value, fallback) => Number.parseInt(value, 10) || fallback;
const VECTORS = values.quick ? Math.min(num(values.vectors, 3000), 3000) : num(values.vectors, 100000);
const QUERIES = values.quick ? Math.min(num(values.queries, 24), 24) : num(values.queries, 64);
const DIM = values.quick ? Math.min(num(values.dim, 128), 128) : num(values.dim, 256);
const TOPICS = values.quick ? Math.min(num(values.topics, 64), 64) : num(values.topics, 256);
const FILES = values.quick ? Math.min(num(values.files, 60), 60) : num(values.files, 2000);
const HARD = Math.min(0.5, Math.max(0, Number(values.hard) || 0));
const PROBES = [...new Set(values.probes.split(',').map(part => Number(part)).filter(n => Number.isInteger(n) && n > 0))];
if (!Number.isInteger(VECTORS) || VECTORS < 1000)
    throw new Error('--vectors must be an integer >= 1000');
if (VECTORS > 200000)
    throw new Error('The dense index caps at 200000 vectors (APEX_V2_MAX_VECTORS); use a smaller --vectors or raise the cap separately.');
if (QUERIES < 1 || QUERIES > 1000)
    throw new Error('--queries must be in 1..1000');
if (DIM < 2 || DIM > 4096)
    throw new Error('--dim must be in 2..4096');

const seedString = values.seed;
function random(seed) {
    let state = seed >>> 0;
    return () => {
        state ^= state << 13; state >>>= 0;
        state ^= state >> 17; state >>>= 0;
        state ^= state << 5; state >>>= 0;
        return state / 4294967296;
    };
}
const randomValues = random(createHash('sha256').update(seedString).digest());
const pick = list => list[Math.floor(randomValues() * list.length)];
const shuffle = list => {
    const copy = [...list];
    for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(randomValues() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
};

const WORDS = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega cache token retry index query vector cluster shard lane buffer schema route worker queue policy audit mesh lease clock ledger scope trace span metric facet lattice vortex nexus prism canyon delta fractal helix vortex junction portal relay ledger beacon cipher delta ember flare granite marble nexus orchard ridge summit valley winter azure coral dawn haze meadow nickel ocean quartz rust sand thunder wheat zinc granite'.split(/\s+/).filter((word, index, all) => all.indexOf(word) === index);
const ACTIONS = 'handle process resolve build load save fetch parse validate render emit merge route cache sync refresh inspect dispatch record translate compile verify'.split(' ');
const NOUNS = 'invoices sessions pipelines workers metrics schemas queues policies leases tokens indexes shards basins channels circuits drafts exports imports audits batches metrics records'.split(' ');

const PER_FILE = Math.max(10, Math.ceil(VECTORS / FILES));
const fileCount = Math.max(1, Math.ceil(VECTORS / PER_FILE));
const actualVectors = fileCount * PER_FILE;
if (actualVectors > 200000)
    throw new Error('Generated corpus exceeds the 200000 vector cap');

const topics = Array.from({ length: TOPICS }, (_, index) => ({
    id: index,
    words: shuffle(WORDS).slice(0, 8),
}));
const topicCounts = new Uint32Array(TOPICS);
const topicFor = () => {
    // Balanced sampling: prefer the least-used topic, with deterministic jitter.
    let best = 0;
    for (let attempt = 0; attempt < 8; attempt++) {
        const candidate = Math.floor(randomValues() * TOPICS);
        if (topicCounts[candidate] < topicCounts[best])
            best = candidate;
    }
    topicCounts[best]++;
    return best;
};

const functions = [];
for (let index = 0; index < actualVectors; index++) {
    const file = Math.floor(index / PER_FILE);
    const topic = topics[topicFor()];
    const action = pick(ACTIONS);
    const noun = pick(NOUNS);
    const seq = String(index).padStart(6, '0');
    const [t1, t2, t3, t4, t5, t6] = topic.words;
    functions.push({ file, name: `${action}${noun[0].toUpperCase()}${noun.slice(1)}${seq}`, topic: topic.id, text: `export function ${action}${noun[0].toUpperCase()}${noun.slice(1)}${seq}(input: string) {
  const a = ${t1};
  const b = ${t2} + ${t3};
  const c = ${t4} * ${t5};
  const d = a - b + ${t6};
  if (!input) throw new Error("${t1}_${seq}");
  return String(d) + input;
}` });
}

const byFile = new Map();
for (const fn of functions) {
    if (!byFile.has(fn.file))
        byFile.set(fn.file, []);
    byFile.get(fn.file).push(fn.text);
}

const temp = await mkdtemp(path.join(os.tmpdir(), 'apex-ann-scale-'));
const root = path.join(temp, 'repo');
const cacheDir = path.join(temp, 'cache');
let server;
let index;
const report = {
    generatedAt: new Date().toISOString(),
    config: {
        vectors: actualVectors,
        requestedVectors: VECTORS,
        queries: QUERIES,
        dim: DIM,
        topics: TOPICS,
        files: fileCount,
        perFile: PER_FILE,
        hardShare: HARD,
        seed: seedString,
        maxVectorsCap: 200000,
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        cpuCount: os.cpus().length,
        gitRevision: (await readFile('.git/HEAD', 'utf8').catch(() => null))?.trim() ?? null,
    },
};

function percentile(xs, p) {
    if (!xs.length)
        return null;
    const sorted = [...xs].sort((a, b) => a - b);
    return sorted[Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1))];
}
const mean = xs => xs.reduce((sum, value) => sum + value, 0) / xs.length;
const mb = bytes => bytes / 1024 / 1024;

function startServer() {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [path.join('benchmark', 'deterministic-embed-server.mjs'), '--dim', String(DIM)], {
            cwd: path.resolve('opencode/v2'),
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        let line = '';
        const timer = setTimeout(() => reject(new Error('embedding server did not start')), 15000);
        child.stdout.on('data', chunk => {
            line += chunk;
            const index = line.indexOf('\n');
            if (index < 0)
                return;
            clearTimeout(timer);
            try { resolve({ child, port: JSON.parse(line.slice(0, index)).port }); }
            catch (error) { reject(error); }
        });
        child.stderr.on('data', chunk => process.stderr.write(chunk));
        child.on('exit', code => { if (code) reject(new Error(`embedding server exited ${code}`)); });
    });
}

async function stopServer() {
    if (!server)
        return;
    server.child.kill('SIGTERM');
    await new Promise(resolve => server.child.once('exit', resolve));
    server = null;
}

async function writeCorpus() {
    await mkdir(root, { recursive: true });
    let written = 0;
    for (const [file, texts] of byFile) {
        await writeFile(path.join(root, 'src', `modules`, String(file).padStart(5, '0'), 'service.ts'), texts.join('\n\n') + '\n');
        written += texts.length;
    }
    if (written !== actualVectors)
        throw new Error(`corpus write mismatch: ${written} != ${actualVectors}`);
}

async function startIndex(ann) {
    const env = {
        APEX_V2_AUTO: '0',
        APEX_V2_SEMANTIC: '0',
        APEX_V2_ANN: ann ? '1' : '0',
        APEX_V2_MAX_VECTORS: String(Math.min(200000, Math.max(20000, actualVectors + 1000))),
        APEX_V2_MAX_CHUNKS: String(Math.min(1000000, Math.max(100000, actualVectors + 1000))),
        APEX_V2_BATCH: '128',
        APEX_V2_EMBED_MODEL: 'apex-deterministic-v1',
        APEX_V2_EMBED_REVISION: 'deterministic-v1',
        APEX_V2_EMBED_DIM: String(DIM),
        APEX_V2_EMBED_URL: `http://127.0.0.1:${server.port}/api/embed`,
        APEX_V2_EMBED_API: 'ollama',
        APEX_V2_INFER_TIMEOUT_MS: '180000',
        APEX_V2_INFER_FALLBACK: 'off',
    };
    return ApexIndex.open(root, configFromEnv(env), { cacheDir });
}

function embedQueries(texts) {
    return fetch(`http://127.0.0.1:${server.port}/api/embed`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'apex-deterministic-v1', input: texts, truncate: false }),
    }).then(response => response.json()).then(body => body.embeddings.map(vector => encodeVector(vector, DIM)));
}

function loadMatrix(db, profile, dimension) {
    const ids = [];
    const matrix = new Float32Array(actualVectors * dimension);
    const statement = db.prepare(`SELECT c.id id, e.vector vector FROM chunks c JOIN embeddings e ON e.key=c.embed_key AND e.profile=? WHERE c.rowid>? ORDER BY c.rowid LIMIT 5000`);
    let cursor = 0;
    for (;;) {
        const rows = statement.all(profile, cursor);
        if (!rows.length)
            break;
        for (const row of rows) {
            const offset = ids.length * dimension;
            ids.push(row.id);
            const values = new Float32Array(row.vector.buffer, row.vector.byteOffset, row.vector.length / 4);
            matrix.set(values, offset);
            cursor += 1;
        }
        if (rows.length < 5000)
            break;
    }
    if (ids.length !== actualVectors)
        throw new Error(`expected ${actualVectors} vectors, loaded ${ids.length}`);
    return { ids, matrix };
}

function exactTop(matrix, ids, query, k) {
    const best = [];
    for (let index = 0; index < ids.length; index++) {
        const base = index * DIM;
        let score = 0;
        for (let d = 0; d < DIM; d++)
            score += matrix[base + d] * query[d];
        const candidate = { score, id: ids[index] };
        let position = best.length;
        while (position > 0 && (best[position - 1].score < candidate.score || (best[position - 1].score === candidate.score && best[position - 1].id > candidate.id))) {
            best[position] = best[position - 1];
            position--;
        }
        best[position] = candidate;
        if (best.length > k)
            best.length = k;
    }
    return best.slice(0, k).map(item => item.id);
}

function parseCandidates(note) {
    const match = /prefilter \((\d+)\/(\d+)\)/.exec(note ?? '');
    return match ? { candidates: Number(match[1]), total: Number(match[2]), route: note.startsWith('ivf') ? 'ivf' : 'scan' } : null;
}

async function measureDense(index, queries, limit, label) {
    const rows = [];
    for (const query of queries) {
        const started = performance.now();
        const result = await index.dense(query.text, limit, undefined);
        rows.push({ ...query, ids: result.ids, note: result.note, ms: performance.now() - started, label });
    }
    return rows;
}

function summarize(rows, exactById) {
    const latencies = rows.map(row => row.ms);
    const recalls = rows.map(row => {
        const truth = exactById.get(row.query) ?? [];
        const hits = row.ids.filter(id => truth.includes(id)).length;
        return hits / Math.max(1, truth.length);
    });
    const candidates = rows.map(row => parseCandidates(row.note)).filter(Boolean).map(item => item.candidates);
    const ivf = rows.filter(row => (parseCandidates(row.note)?.route ?? 'scan') === 'ivf').length;
    return {
        queries: rows.length,
        ivfQueries: ivf,
        scanFallbackQueries: rows.length - ivf,
        recall10: mean(recalls),
        p50Ms: percentile(latencies, 0.5),
        p95Ms: percentile(latencies, 0.95),
        meanMs: mean(latencies),
        candidateP50: percentile(candidates, 0.5),
        candidateMax: candidates.length ? Math.max(...candidates) : null,
        notes: [...new Set(rows.map(row => row.note))].slice(0, 4),
    };
}

try {
    report.server = { harness: 'deterministic bag-of-words endpoint (not a semantic model)' };
    await writeCorpus();
    server = await startServer();
    report.server.port = server.port;

    const t0 = performance.now();
    index = await startIndex(false);
    const cold = await index.refresh();
    const coldMs = performance.now() - t0;
    const warmStart = performance.now();
    const warm = await index.refresh();
    const warmMs = performance.now() - warmStart;
    if (cold.chunks !== actualVectors || cold.vectors !== actualVectors)
        throw new Error(`unexpected build sizes: chunks=${cold.chunks} vectors=${cold.vectors} expected=${actualVectors}`);
    report.build = {
        coldRefreshMs: coldMs,
        warmReconcileMs: warmMs,
        files: cold.files,
        chunks: cold.chunks,
        vectors: cold.vectors,
        symbols: cold.symbols,
        edges: cold.edges,
        phase: cold.phase,
        embedding: cold.embedding,
        semantic: cold.semantic,
        parseErrors: cold.parseErrors,
        changed: cold.changed,
        memory: { rssAfterBuildMB: mb(process.memoryUsage().rss), heapAfterBuildMB: mb(process.memoryUsage().heapUsed) },
    };

    const rssBeforeQueries = process.memoryUsage().rss;
    const { ids, matrix } = loadMatrix(index.db, index.config.embed.profile, DIM);
    const queries = [];
    const usedTopics = new Set();
    for (let index = 0; index < QUERIES; index++) {
        const hard = randomValues() < HARD;
        let topicIndex = Math.floor(randomValues() * TOPICS);
        usedTopics.add(topicIndex);
        const topic = topics[topicIndex];
        let words = shuffle(topic.words).slice(0, hard ? 2 : 5 + Math.floor(randomValues() * 3));
        if (!hard && randomValues() < 0.12) {
            // Ambiguous query: vocabulary from a second topic. Exact ground truth
            // still determines relevance; this probes multi-cluster recall.
            const other = topics[Math.floor(randomValues() * TOPICS)];
            words = shuffle([...words, ...other.words.slice(0, 2)]);
        }
        queries.push({ id: `q${index}`, topic: topicIndex, hard, text: words.join(' '), tokens: words });
    }
    const queryVectors = await embedQueries(queries.map(query => query.text));
    const exactById = new Map();
    const exactT0 = performance.now();
    for (let index = 0; index < queries.length; index++)
        exactById.set(queries[index].text, exactTop(matrix, ids, queryVectors[index], 10));
    report.exactReference = { ms: performance.now() - exactT0, queries: queries.length, note: 'top-10 by full rescore of every stored vector' };

    const scanRows = await measureDense(index, queries, 10, 'scan');
    report.fullScan = summarize(scanRows, exactById);
    report.fullScan.rows = scanRows.map(row => ({ id: row.id, topic: row.topic, hard: row.hard, recall: row.ids.filter(id => (exactById.get(row.query) ?? []).includes(id)).length / 10, ms: row.ms, candidates: parseCandidates(row.note)?.candidates ?? null, note: row.note }));

    await index.close();
    const annConfig = await startIndex(true);
    index = annConfig;
    const annBuildStart = performance.now();
    const annBuilt = await index.refresh();
    report.annBuild = {
        ms: performance.now() - annBuildStart,
        files: annBuilt.files,
        chunks: annBuilt.chunks,
        vectors: annBuilt.vectors,
        phase: annBuilt.phase,
        embedding: annBuilt.embedding,
        centroids: index.db.prepare('SELECT count(*) n FROM vector_centroids').get().n,
        clusters: index.db.prepare('SELECT count(*) n FROM vector_clusters').get().n,
    };
    if (report.annBuild.centroids < 2 || report.annBuild.clusters !== actualVectors)
        throw new Error(`ANN structures incomplete: centroids=${report.annBuild.centroids} clusters=${report.annBuild.clusters} expected=${actualVectors}`);

    // Warm the JIT with one query per probe setting before recording latencies.
    const warmup = queries[0];
    await index.dense(warmup.text, 10, undefined);

    const configs = PROBES.map(probes => ({ name: `p${probes}`, probes }));
    const sweep = [];
    for (const config of configs) {
        index.config.annProbes = config.probes === 0 ? undefined : config.probes;
        const rows = await measureDense(index, queries, 10, config.name);
        const summary = summarize(rows, exactById);
        sweep.push({ ...config, ...summary, rows: rows.map(row => ({ id: row.id, topic: row.topic, hard: row.hard, recall: row.ids.filter(id => (exactById.get(row.query) ?? []).includes(id)).length / 10, ms: row.ms, candidates: parseCandidates(row.note)?.candidates ?? null, route: parseCandidates(row.note)?.route ?? 'scan', note: row.note })) });
    }
    report.sweep = sweep;
    report.bestByRecall = sweep.reduce((best, item) => item.recall10 > best.recall10 ? item : best, sweep[0]);

    // Incremental update: append one function to an existing file and verify it
    // is indexed and ANN-reassigns without a full rebuild.
    const updateFile = path.join(root, 'src', 'modules', '00000', 'service.ts');
    const updateSource = await readFile(updateFile, 'utf8');
    const updateChunk = functions[actualVectors - 1];
    const updatedText = `${updateSource}\n\nexport function late${updateChunk.name.slice(3)}(input: string) { return input + "late"; }\n`;
    await writeFile(updateFile, updatedText);
    index.db.prepare('INSERT OR IGNORE INTO dirty VALUES(?)').run('src/modules/00000/service.ts');
    const updateStart = performance.now();
    const updated = await index.refresh();
    report.update = {
        ms: performance.now() - updateStart,
        changed: updated.changed,
        chunks: updated.chunks,
        vectors: updated.vectors,
        phase: updated.phase,
        clusters: index.db.prepare('SELECT count(*) n FROM vector_clusters').get().n,
        note: 'one file appended with one function; dirty injected like the scale-benchmark harness',
    };
    const lateQuery = `late${updateChunk.name.slice(3)}`;
    const late = await index.dense(lateQuery, 5, undefined);
    report.update.found = late.ids.length > 0 && late.ids[0] === (await index.db.prepare('SELECT id FROM chunks WHERE code LIKE ? LIMIT 1').get(`%${lateQuery}%`))?.id;
    report.update.recall = late.ids.slice(0, 5).filter(id => id).length;

    const sizes = {};
    for (const suffix of ['index.sqlite', 'index.sqlite-wal', 'index.sqlite-shm']) {
        const file = path.join(cacheDir, sha(root), suffix);
        if (existsSync(file))
            sizes[suffix] = mb((await stat(file)).size);
    }
    report.memory = {
        rssBeforeQueriesMB: mb(rssBeforeQueries),
        rssAfterAllMB: mb(process.memoryUsage().rss),
        heapAfterAllMB: mb(process.memoryUsage().heapUsed),
        peakRssMB: Math.max(report.build.memory.rssAfterBuildMB, report.memory.rssAfterAllMB),
        dbFilesMB: Object.values(sizes).reduce((sum, value) => sum + value, 0),
        files: sizes,
    };
    report.summary = {
        fullScanRecall10: report.fullScan.recall10,
        fullScanP50Ms: report.fullScan.p50Ms,
        bestRecall: report.bestByRecall.recall10,
        bestConfig: `${report.bestByRecall.probes} probes`,
        bestP50Ms: report.bestByRecall.p50Ms,
        maxVectors: actualVectors,
        capNote: 'APEX_V2_MAX_VECTORS=200000; APEX_V2_MAX_CHUNKS raised to match the corpus',
    };
    console.log(JSON.stringify(report, null, 2));
}
finally {
    await index?.close().catch(() => { });
    await stopServer();
    if (!values.keep)
        await rm(temp, { recursive: true, force: true });
    else
        process.stderr.write(`kept ${temp}\n`);
}