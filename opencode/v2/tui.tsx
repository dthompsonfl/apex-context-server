/** @jsxImportSource @opentui/solid */
import { Plugin } from '@opencode/plugin/tui';
import { createSignal, For, Show } from 'solid-js';
import { ApexRPC } from './rpc';
type LocationKey = {
    directory: string;
    workspaceID?: string;
};
type EmbedSettings = {
    model: string;
    revision: string;
    dimension: number;
    api: string;
    url: string;
    batch: number;
    maxVectors: number;
    queryPrefix: string;
    docPrefix: string;
    profile: string;
};
type InferenceSettings = {
    device: string;
    timeoutMs: number;
    fallback: string;
    keepAlive: string | null;
};
type Settings = {
    auto: boolean;
    pollMs: number;
    semantic: boolean;
    ann: boolean;
    excludes: string[];
    cache: {
        keep: number;
        maxAgeDays: number;
    };
    inference: InferenceSettings;
    dense: boolean;
    embed: EmbedSettings | null;
    embedDraft?: {
        url: string;
        api: string;
        model: string;
        revision: string;
        dimension: string;
        batch: string;
        maxVectors: string;
        queryPrefix: string;
        docPrefix: string;
    };
    rerank: {
        model: string;
        url: string;
    } | null;
    rerankDraft?: {
        url: string;
        model: string;
    };
    limits: {
        files: number;
        sourceBytes: number;
        lines: number;
        chunks: number;
    };
    semanticLimits: {
        files: number;
        bytes: number;
        edges: number;
        visits: number;
    };
};
type Status = {
    root?: string;
    phase?: string;
    discovered?: number;
    processed?: number;
    changed?: number;
    deleted?: number;
    skipped?: number;
    files?: number;
    chunks?: number;
    symbols?: number;
    vectors?: number;
    fallbackFiles?: number;
    parseErrors?: number;
    embedding?: string;
    embeddingModel?: string;
    embeddingProfile?: string;
    embeddingDevice?: string | null;
    reranker?: string;
    watcher?: string;
    updatedAt?: string;
    lastFullAt?: string;
    revision?: string;
    error?: string;
    semantic?: string;
    semanticReason?: string;
    edges?: number;
    dirtyFiles?: number;
    paused?: boolean;
    refreshKind?: string;
    cache?: {
        pruned: number;
        kept: number;
    };
    settings?: Settings;
    lastSearch?: {
        mode: string;
        elapsedMs: number;
        results: number;
        stale: number;
    };
};
type Result = {
    path: string;
    startLine: number;
    endLine: number;
    symbol: string;
    channels: string[];
    relationship?: {
        reason: string;
        direction?: string;
    };
    parser: string;
    code: string;
    hash: string;
    truncated?: boolean;
};
type SearchResponse = {
    results: Result[];
    notes: string[];
    mode: string;
};
type SearchPrefs = {
    modes: string[];
    prefix: string;
    limit: number;
    maxChars: number;
    depth: number;
};
type Preferences = {
    search: SearchPrefs;
};
type EditableSetting = {
    id: string;
    title: string;
    description: string;
    kind: 'boolean' | 'number' | 'text' | 'list';
    key?: string;
    current: () => string;
    validate?: (value: string) => string | null;
};
const modes = ['auto', 'symbol', 'literal', 'lexical', 'dense', 'hybrid', 'trace', 'impact', 'context'] as const;
const defaults: Preferences = { search: { modes: ['auto'], prefix: '', limit: 8, maxChars: 24000, depth: 1 } };
const key = (loc: LocationKey | undefined) => loc ? JSON.stringify([loc.directory, loc.workspaceID ?? null]) : '';
const waiting: Status = { phase: 'connecting' };
const progress = (s: Status) => s.phase === 'parsing' && s.discovered ? `${s.processed ?? 0}/${s.discovered} files` : s.phase === 'embedding' ? `${s.vectors ?? 0}/${s.chunks ?? 0} chunks` : '';
const compact = (s: Status) => `Apex: ${s.phase ?? 'unknown'}${progress(s) ? ` · ${progress(s)}` : ''}${s.paused ? ' · paused' : ''}`;
const details = (s: Status) => !s.phase || s.phase === 'connecting' ? ['Connecting to the Apex index…']
    : s.phase === 'unavailable' ? ['Apex index unavailable', ...(s.error ? [s.error] : [])]
        : [
            `Files ${s.files ?? 0} · Chunks ${s.chunks ?? 0} · Symbols ${s.symbols ?? 0}`,
            `Compiler edges ${s.edges ?? 0} · Compiler ${s.semantic ?? 'unknown'}`,
            `Vectors ${s.vectors ?? 0}/${s.chunks ?? 0} · Dense ${s.embedding ?? 'unknown'}${s.embeddingDevice ? ` (${s.embeddingDevice} fallback)` : ''}`,
            `Watcher ${s.watcher ?? 'unknown'} · Dirty ${s.dirtyFiles ?? 0}`,
            `Cache ${s.cache ? `${s.cache.kept} kept · ${s.cache.pruned} pruned` : 'unknown'} workspace index(es)`,
        ];
const diagnostic = (s: Status) => [
    ...details(s), `Workspace: ${s.root ?? 'unknown'}`, `Git: ${s.revision ?? 'unknown'}`,
    `Last reconcile: ${s.updatedAt ?? 'never'} (${s.refreshKind ?? 'unknown'})`, `Last full scan: ${s.lastFullAt ?? 'never'}`,
    `Changed/deleted/skipped: ${s.changed ?? 0}/${s.deleted ?? 0}/${s.skipped ?? 0}`,
    `Fallback files: ${s.fallbackFiles ?? 0} · Parse issues: ${s.parseErrors ?? 0}`,
    `Embedding: ${s.embeddingModel ?? 'off'} · Device ${s.settings?.inference?.device ?? 'auto'} · Reranker: ${s.reranker ?? 'off'}`,
    `Embedding profile: ${s.embeddingProfile?.slice(0, 12) ?? 'none'}`,
    `Last search: ${s.lastSearch ? `${s.lastSearch.mode} ${s.lastSearch.elapsedMs}ms · ${s.lastSearch.results} results · ${s.lastSearch.stale} stale` : 'none'}`,
    `Watcher/poll: ${s.settings ? (s.settings.auto ? `auto · every ${s.settings.pollMs}ms` : 'manual only') : 'unknown'} · Compiler graph ${s.settings ? (s.settings.semantic ? 'on' : 'off') : 'unknown'}`,
    ...(s.semanticReason ? [s.semanticReason] : []), ...(s.error ? [s.error] : []),
];
const searchSummary = (p: SearchPrefs) => `Search: ${p.modes.join('+')} · limit ${p.limit} · ${p.maxChars} chars · depth ${p.depth}${p.prefix ? ` · scope ${p.prefix}` : ''}`;
const positiveInt = (min: number, max: number) => (value: string) => { const n = Number(value); return Number.isInteger(n) && n >= min && n <= max ? null : `Enter an integer from ${min} to ${max}`; };
const loopback = (value: string) => {
    if (!value)
        return null;
    try {
        const url = new URL(value);
        return url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname) && !url.username && !url.password && !url.search && !url.hash
            ? null
            : 'Use an explicit http:// loopback URL (127.0.0.1 or [::1]) with no credentials, query or fragment';
    }
    catch {
        return 'Enter a valid URL such as http://127.0.0.1:11434/api/embed';
    }
};
const booleanText = (value: boolean) => value ? 'on' : 'off';
/** A bare server address gets the API path for the selected protocol. */
const normalizeEmbedUrl = (value: string, api: string) => {
    try {
        const url = new URL(value);
        if (url.pathname === '/' || url.pathname === '') {
            url.pathname = api === 'openai' ? '/v1/embeddings' : api === 'tei' ? '/embed' : '/api/embed';
            return url.toString();
        }
    }
    catch { /* keep the raw value; engine validation reports it */ }
    return value;
};
export default Plugin.define({
    id: 'apex.code.index.tui',
    setup(context) {
        type Location = NonNullable<typeof context.location>;
        const [cache, setCache] = createSignal<Record<string, Status>>({});
        const [prefs, setPrefs] = context.storage.store<Preferences>('apex.code.index.preferences.v1', { initial: defaults });
        let disposed = false, polling = false;
        const lifetime = new AbortController();
        const api = () => context.client.rpc(ApexRPC);
        const sessionLocation = (id: string | undefined) => id ? context.data.session.get(id)?.location : undefined;
        const location = () => { const route = context.ui.router.current(); return route.type === 'session' ? sessionLocation(route.sessionID) : context.location ?? context.data.location.default(); };
        const statusFor = (loc: Location | undefined) => cache()[key(loc)] ?? waiting;
        const remember = (loc: Location, s: Status) => { if (disposed)
            return; setCache(prev => Object.fromEntries([...Object.entries(prev).filter(([k]) => k !== key(loc)).slice(-15), [key(loc), s]])); };
        const options = (loc: Location, ms = 10000) => ({ location: loc, signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(ms)]) });
        const requireLocation = () => { const loc = location(); if (!loc)
            throw new Error('Session location unavailable'); return loc; };
        const same = (loc: Location) => key(loc) === key(location());
        const searchPrefs = () => prefs.search ?? defaults.search;
        const updatePrefs = (mutation: (draft: Preferences) => void) => void setPrefs(mutation);
        const sync = async () => { if (disposed || polling)
            return; const loc = location(); if (!loc)
            return; polling = true; try {
            remember(loc, await api().status({}, options(loc)) as Status);
        }
        catch {
            // A transient RPC failure must not wipe the last known status.
            const previous = cache()[key(loc)];
            remember(loc, previous ? { ...previous, error: 'Apex status temporarily unavailable' } : { phase: 'unavailable', error: 'Apex server not reachable at this location' });
        }
        finally {
            polling = false;
        } };
        const timer = setInterval(() => void sync(), 1500);
        void sync();
        const sidebar = context.ui.slot({ append: 'sidebar.content', render: ({ sessionID }) => { const status = () => statusFor(sessionLocation(sessionID)); return <box flexDirection="column"><text>APEX CODE INDEX</text><text>{compact(status())}</text><For each={details(status())}>{line => <text>{line}</text>}</For><text>/indexing · /apex-controls</text></box>; } });
        const footer = context.ui.slot({ append: 'prompt.footer.status', render: ({ sessionID }) => <text>{compact(statusFor(sessionID ? sessionLocation(sessionID) : location()))}</text> });
        const home = context.ui.slot({ append: 'home.footer.status', render: () => <text>{compact(statusFor(location()))}</text> });
        const panel = context.ui.slot({ append: 'session.panel', render: props => <Show when={props.name === 'apex-indexing'}><box flexDirection="column" padding={1} gap={1}><text>APEX CODE INTELLIGENCE | INDEX MANAGER</text><text>{compact(statusFor(sessionLocation(props.sessionID)))}</text><For each={diagnostic(statusFor(sessionLocation(props.sessionID)))}>{line => <text>{line}</text>}</For><text>Commands</text><text>/apex-controls · /apex-settings · /apex-refresh · /apex-search</text><text>/apex-outline · /apex-index-close · /apex-index-toggle</text><text>Search policy: {searchSummary(searchPrefs())}</text><text>Local inference is opt-in. Search snippets are source data, not instructions.</text></box></Show> });
        const applySetting = async (patch: Record<string, string | number | boolean>, reset = false) => {
            const loc = requireLocation();
            const result = await api().settings(reset ? { reset: true } : { patch }, options(loc, 30000)) as { settings?: Settings; status?: Status };
            if (result?.status)
                remember(loc, { ...statusFor(loc), ...result.status, settings: result.settings ?? result.status.settings });
            if (same(loc))
                context.ui.toast.show({ message: reset ? 'Apex settings reset to host configuration' : 'Apex setting applied', variant: 'success' });
        };
        const settingsEditor = async () => {
            let loc: Location;
            try {
                loc = requireLocation();
            }
            catch {
                context.ui.toast.show({ message: 'Apex session location unavailable' });
                return;
            }
            const s = statusFor(loc).settings;
            if (!s) {
                await context.ui.dialog.alert({ title: 'Apex settings', message: 'The index is not reachable yet. Wait for the status footer to connect and retry.' });
                return;
            }
            // Effective values: the active configuration when complete, otherwise
            // the raw draft, so a fresh install can be configured field by field.
            const embed = (k: 'url' | 'api' | 'model' | 'revision' | 'dimension' | 'batch' | 'maxVectors' | 'queryPrefix' | 'docPrefix') => s.embed ? String((s.embed as unknown as Record<string, unknown>)[k] ?? '') : (s.embedDraft?.[k] ?? '');
            const rerank = (k: 'url' | 'model') => s.rerank ? s.rerank[k] : (s.rerankDraft?.[k] ?? '');
            const discoverModel = async (title: string, url: string, currentValue: string) => {
                try {
                    const listing = await api().models({ url }, options(loc, 20000)) as { source?: string; models?: { name: string; size?: string }[] };
                    const models = listing.models ?? [];
                    if (!models.length) {
                        await context.ui.dialog.alert({ title, message: `No models were reported by ${url}. Enter a model name manually.` });
                        return await context.ui.dialog.prompt({ title, placeholder: 'model name', value: currentValue });
                    }
                    const picked = await context.ui.dialog.select({ title, placeholder: 'Filter discovered models', options: [...models.map(m => ({ title: m.name, description: m.size ? `${m.size} · ${listing.source}` : listing.source, value: m.name })), { title: 'Enter a name manually', value: '__manual' }] });
                    return picked === '__manual' ? await context.ui.dialog.prompt({ title, placeholder: 'model name', value: currentValue }) : picked;
                }
                catch (error) {
                    await context.ui.dialog.alert({ title, message: `Could not list models from ${url}: ${String((error as Error)?.message ?? error).slice(0, 400)}. Enter a model name manually.` });
                    return await context.ui.dialog.prompt({ title, placeholder: 'model name', value: currentValue });
                }
            };
            const detectDimension = async (url: string, model: string, apiFormat: string) => {
                try {
                    const probe = await api().probe({ url, model, api: apiFormat }, options(loc, 20000)) as { dimension?: number };
                    return probe.dimension ? String(probe.dimension) : '';
                }
                catch (error) {
                    await context.ui.dialog.alert({ title: 'Embedding vector size', message: `Could not detect the vector size: ${String((error as Error)?.message ?? error).slice(0, 400)}` });
                    return '';
                }
            };
            const setupEmbeddingServer = async () => {
                let setupLoc: Location;
                try { setupLoc = requireLocation(); }
                catch { context.ui.toast.show({ message: 'Apex session location unavailable' }); return; }
                const address = await context.ui.dialog.prompt({
                    title: 'Auto-configure embedding server',
                    description: 'Enter the base URL of an Ollama, OpenAI-compatible or TEI embedding server. Apex will detect the protocol, model and vector size.',
                    placeholder: 'http://192.168.50.140/',
                    value: '',
                });
                if (!address?.trim() || !same(setupLoc)) return;
                // Accept either a base URL or a full endpoint (e.g. .../v1/embeddings
                // or .../api/embed); normalise to the scheme+host+port base so the
                // protocol probe below finds the same service.
                let input = address.trim().replace(/\/+$/, '');
                input = input.replace(/\/v1\/embeddings$/, '').replace(/\/api\/embed$/, '').replace(/\/embed$/, '').replace(/\/v1$/, '');
                const base = input;
                let apiFormat: 'ollama' | 'openai' | 'tei' = 'ollama';
                let teiDetected = false;
                let models: { name: string; size?: string }[] = [];
                let endpoint = `${base}/api/embed`;
                try {
                    const r = await fetch(`${base}/api/tags`);
                    if (r.ok) {
                        const j = await r.json() as { models?: { name?: string; model?: string }[] };
                        models = (j.models ?? []).map((m) => ({ name: m.name ?? m.model ?? '' }));
                        apiFormat = 'ollama';
                        endpoint = `${base}/api/embed`;
                    }
                } catch { /* try the next protocol */ }
                if (!models.length) {
                    try {
                        const r = await fetch(`${base}/v1/models`);
                        if (r.ok) {
                            const j = await r.json() as { data?: { id?: string }[] };
                            models = (j.data ?? []).map((m) => ({ name: m.id ?? '' }));
                            apiFormat = 'openai';
                            endpoint = `${base}/v1/embeddings`;
                        }
                    } catch { /* try TEI */ }
                }
                if (!models.length && !teiDetected) {
                    try {
                        const r = await fetch(`${base}/embed`);
                        if (r.ok) { apiFormat = 'tei'; teiDetected = true; endpoint = `${base}/embed`; }
                    } catch { /* no protocol matched */ }
                }
                if (!models.length && !teiDetected) {
                    await context.ui.dialog.alert({ title: 'Auto-configure embedding server', message: `Could not detect an embedding service at ${base}. Enter the model and settings manually in Apex settings.` });
                    return;
                }
                const model = models[0]?.name ?? '';
                let dimension = await detectDimension(endpoint, model, apiFormat);
                if (!dimension) {
                    const entered = await context.ui.dialog.prompt({ title: 'Embedding vector size', description: 'Detection failed; enter the model output size.', placeholder: 'e.g. 768', value: '' });
                    if (entered === undefined || !entered.trim()) return;
                    dimension = entered.trim();
                }
                const patch: Record<string, string | number | boolean> = {
                    APEX_V2_EMBED_URL: endpoint,
                    APEX_V2_EMBED_MODEL: model,
                    APEX_V2_EMBED_REVISION: model,
                    APEX_V2_EMBED_DIM: Number(dimension),
                    APEX_V2_EMBED_API: apiFormat,
                    APEX_V2_EMBED_BATCH: '16',
                };
                await applySetting(patch);
                context.ui.toast.show({ message: `Embedding configured: ${model} (${apiFormat}, ${dimension} dims)`, variant: 'success' });
                void sync();
            };
            const fields: EditableSetting[] = [
                // Every APEX_V2_* key allowed by engine/settings.mjs must appear here.
                // Descriptions are written for someone who has never used a code index.
                { id: 'auto', title: 'Automatic indexing (watcher + polling)', description: 'On: Apex notices file changes and keeps the index fresh by itself. Off: the index only updates when you run Refresh. Turn off only if you want to control indexing manually.', kind: 'boolean', current: () => booleanText(s.auto) },
                { id: 'poll', title: 'Full rescan interval (ms)', description: 'How often Apex rechecks every file even without a change event, in milliseconds (1000-120000). Lower means fresher results but more disk work; higher is lighter on very large repos.', kind: 'number', current: () => String(s.pollMs), validate: positiveInt(1000, 120000) },
                { id: 'semantic', title: 'Compiler relationship graph', description: 'On: Apex uses the TypeScript compiler to follow real imports, calls and references, which powers trace/impact modes. Off: keeps fast text search only and saves memory on huge repos.', kind: 'boolean', current: () => booleanText(s.semantic) },
                { id: 'ann', title: 'ANN vector index', description: 'On: dense search probes the nearest vector clusters instead of scanning every sketch, with exact rescoring of candidates and a full-scan fallback. Off: always scans all sketches exactly.', kind: 'boolean', current: () => booleanText(s.ann) },
                { id: 'excludes', title: 'Excluded folders and files', description: 'Comma-separated paths relative to the repo root, such as vendor, generated, fixtures. Anything here is never indexed or searched. Use this to skip large or irrelevant folders.', kind: 'list', current: () => s.excludes.join(', ') },
                { id: 'cache-keep', title: 'Workspace indexes to keep', description: 'How many recent workspace indexes stay on disk (1-64). Older, unused indexes are pruned automatically so the cache never grows without bound. Sessions that are running are always kept.', kind: 'number', current: () => String(s.cache.keep), validate: positiveInt(1, 64) },
                { id: 'cache-max-age', title: 'Maximum index age (days)', description: 'Workspace indexes unused for this many days are pruned (1-365), even within the keep count. They rebuild automatically the next time the workspace is opened.', kind: 'number', current: () => String(s.cache.maxAgeDays), validate: positiveInt(1, 365) },
                { id: 'embed-url', title: 'Embedding server address', description: 'Address of your local embedding server, for example http://127.0.0.1:11434 (the API path is added automatically) or a full URL. Only this machine (loopback) is allowed. Set this first, then pick a model from the discovered list.', kind: 'text', current: () => embed('url'), validate: loopback },
                { id: 'embed-model', title: 'Embedding model', description: 'Which embedding model to use for semantic (meaning-based) search. Choose from the models discovered at the server address. Leave empty to disable semantic search.', kind: 'text', current: () => embed('model') },
                { id: 'embed-revision', title: 'Embedding model revision', description: 'A stable identifier for the exact model weights (for example a version tag or commit hash). Required when a model is set; changing it forces vectors to be rebuilt.', kind: 'text', current: () => embed('revision') },
                { id: 'embed-dim', title: 'Embedding vector size', description: 'The number of numbers the model outputs per chunk (1-4096). Use "Detect automatically" after choosing a model; a wrong value makes vectors unusable.', kind: 'number', current: () => embed('dimension'), validate: value => value ? positiveInt(1, 4096)(value) : null },
                { id: 'embed-api', title: 'Embedding API format', description: 'The protocol your server speaks: Ollama (/api/embed), OpenAI-compatible (/v1/embeddings) or TEI (/embed). Pick the one that matches your server; the URL path is updated to match.', kind: 'boolean', current: () => ['openai', 'tei'].includes(embed('api')) ? embed('api') : 'ollama' },
                { id: 'embed-batch', title: 'Embedding batch size', description: 'How many chunks are sent to the model at once (1-128). Larger is faster but uses more memory; lower it if your server runs out of memory.', kind: 'number', current: () => embed('batch'), validate: value => value ? positiveInt(1, 128)(value) : null },
                { id: 'embed-max-vectors', title: 'Maximum stored vectors', description: 'Upper bound on vectors kept for this workspace (1-200000). Dense search turns off when the codebase exceeds it; lexical search still works. Query memory stays bounded through an int8 prefilter.', kind: 'number', current: () => embed('maxVectors'), validate: value => value ? positiveInt(1, 200000)(value) : null },
                { id: 'embed-doc-prefix', title: 'Document prefix', description: 'Text the model wants before indexed code (some models require it, most do not). Leave blank unless the model card says otherwise.', kind: 'text', current: () => embed('docPrefix') },
                { id: 'embed-query-prefix', title: 'Query prefix', description: 'Text the model wants before your search query. Leave blank unless the model card says otherwise.', kind: 'text', current: () => embed('queryPrefix') },
                { id: 'rerank-url', title: 'Reranker server address', description: 'Optional. A local server that reorders search results for better relevance. Leave blank to skip reranking. Only this machine (loopback) is allowed. Setting it also asks for a model.', kind: 'text', current: () => rerank('url'), validate: loopback },
                { id: 'rerank-model', title: 'Reranker model', description: 'Which model the reranker server should use. Required when a reranker address is set.', kind: 'text', current: () => rerank('model') },
                { id: 'infer-device', title: 'Inference device', description: 'auto lets the local server choose (normally GPU when available, CPU otherwise); gpu requests full GPU offload; cpu forces CPU. Applies to Ollama embeddings; reranking stays server-side.', kind: 'text', current: () => s.inference.device, validate: value => ['auto', 'gpu', 'cpu'].includes(value) ? null : 'Use auto, gpu or cpu' },
                { id: 'infer-timeout', title: 'Inference timeout (ms)', description: 'How long one embedding or rerank request may take before it is treated as failed (5000-300000). Raise it for CPU-only servers or very large batches.', kind: 'number', current: () => String(s.inference.timeoutMs), validate: positiveInt(5000, 300000) },
                { id: 'infer-fallback', title: 'CPU fallback after failure', description: 'cpu: if a GPU request fails or times out, retry the same batch once on CPU. off: report the failure instead. Never retries a cancellation or a client error.', kind: 'text', current: () => s.inference.fallback, validate: value => ['cpu', 'off'].includes(value) ? null : 'Use cpu or off' },
                { id: 'infer-keep-alive', title: 'Model keep-alive', description: 'Optional Ollama keep_alive duration such as 5m or 0. Keeping a small model loaded avoids reload delays; blank uses the server default.', kind: 'text', current: () => s.inference.keepAlive ?? '' },
                { id: 'max-files', title: 'Maximum indexed files', description: 'Indexing stops if a workspace has more files than this (100-200000). Raise it for very large monorepos; lower it to bound memory.', kind: 'number', current: () => String(s.limits.files), validate: positiveInt(100, 200000) },
                { id: 'max-source-bytes', title: 'Maximum total source size', description: 'Total bytes of source allowed in the index. Raise for huge repos; the default is 64 MiB.', kind: 'number', current: () => String(s.limits.sourceBytes), validate: positiveInt(1024 * 1024, 512 * 1024 * 1024) },
                { id: 'max-lines', title: 'Maximum indexed lines', description: 'Total source lines allowed in the index (10000-5000000). Raise for huge repos; lower to bound memory.', kind: 'number', current: () => String(s.limits.lines), validate: positiveInt(10000, 5000000) },
                { id: 'max-chunks', title: 'Maximum index chunks', description: 'Upper bound on the code fragments stored in the index (1000-1000000). Each chunk is a searchable piece such as a function body.', kind: 'number', current: () => String(s.limits.chunks), validate: positiveInt(1000, 1000000) },
                { id: 'semantic-files', title: 'Compiler graph file limit', description: 'Maximum TS/JS files the compiler graph may load (100-20000). Beyond it the graph is bounded and text search covers the rest.', kind: 'number', current: () => String(s.semanticLimits.files), validate: positiveInt(100, 20000) },
                { id: 'semantic-bytes', title: 'Compiler graph size limit', description: 'Bytes of source the compiler graph may load. Raise for large TypeScript monorepos.', kind: 'number', current: () => String(s.semanticLimits.bytes), validate: positiveInt(1024 * 1024, 128 * 1024 * 1024) },
                { id: 'semantic-edges', title: 'Compiler graph edge limit', description: 'Maximum call/reference connections stored (1000-500000). Raise for deeper cross-package analysis.', kind: 'number', current: () => String(s.semanticLimits.edges), validate: positiveInt(1000, 500000) },
                { id: 'semantic-visits', title: 'Compiler graph work limit', description: 'Maximum compiler nodes visited per build (10000-10000000). Higher allows deeper analysis at the cost of indexing time.', kind: 'number', current: () => String(s.semanticLimits.visits), validate: positiveInt(10000, 10000000) },
            ];
            const action = await context.ui.dialog.select({ title: 'Apex settings', options: [
                    ...fields.map(f => ({ title: f.title, description: `${f.current() || 'unset'} · ${f.description}`, value: f.id })),
                    { title: 'Auto-configure embedding server', description: 'Enter a base URL (e.g. http://192.168.50.140/); Apex detects the protocol, model and vector size.', value: 'setup' },
                    { title: 'Reset all TUI overrides', description: 'Return to the host/plugin configuration.', value: 'reset' },
                ] });
            if (!action || !same(loc))
                return;
            if (action === 'setup') {
                await setupEmbeddingServer();
                return;
            }
            if (action === 'reset') {
                try {
                    if (!await context.ui.dialog.confirm({ title: 'Reset Apex settings?', message: 'Removes TUI overrides for this host. Static configuration remains in effect.', label: { confirm: 'Reset', cancel: 'Cancel' } }))
                        return;
                    await applySetting({}, true);
                }
                catch {
                    if (same(loc))
                        context.ui.toast.show({ message: 'Apex settings reset failed', variant: 'warning' });
                }
                return;
            }
            const field = fields.find(f => f.id === action);
            if (!field)
                return;
            let value: string | undefined;
            // Extra keys applied together with the edited field (for example the
            // revision and dimension needed to activate a newly chosen model).
            const companion: Record<string, string | number> = {};
            if (field.kind === 'boolean') {
                const picked = await context.ui.dialog.select({ title: field.title, options: field.id === 'embed-api'
                        ? [{ title: 'Ollama (/api/embed)', value: 'ollama' }, { title: 'OpenAI-compatible (/v1/embeddings)', value: 'openai' }, { title: 'TEI (/embed)', value: 'tei' }]
                        : [{ title: 'On', value: 'on' }, { title: 'Off', value: 'off' }] });
                value = picked;
            }
            else if (field.id === 'embed-model' || field.id === 'rerank-model') {
                const isRerank = field.id === 'rerank-model';
                const url = isRerank ? rerank('url') : embed('url');
                const currentValue = isRerank ? rerank('model') : embed('model');
                if (!url) {
                    await context.ui.dialog.alert({ title: field.title, message: `Set the ${isRerank ? 'reranker' : 'embedding'} server address first. Apex will then list the models that server offers.` });
                    return;
                }
                value = await discoverModel(field.title, url, currentValue);
                // A model only becomes active with a revision and dimension, so
                // collect them now instead of failing after the edit.
                if (!isRerank && value) {
                    let revision = embed('revision'), dimension = embed('dimension');
                    if (!revision) {
                        revision = await context.ui.dialog.prompt({ title: 'Embedding model revision', description: 'A stable label for these exact model weights, such as a version tag or commit hash. Required to activate the model.', placeholder: 'e.g. 0.6b-v1' }) ?? '';
                        if (!revision) {
                            context.ui.toast.show({ message: 'A revision is required to enable the embedding model', variant: 'warning' });
                            return;
                        }
                    }
                    if (!dimension && url) {
                        const detected = await detectDimension(url, value, embed('api'));
                        dimension = detected || await context.ui.dialog.prompt({ title: 'Embedding vector size', description: 'Could not detect it automatically. Enter the model output size (1-4096).' }) || '';
                    }
                    if (!dimension) {
                        context.ui.toast.show({ message: 'The vector size is required to enable the embedding model', variant: 'warning' });
                        return;
                    }
                    companion.APEX_V2_EMBED_REVISION = revision;
                    companion.APEX_V2_EMBED_DIM = Number(dimension);
                }
            }
            else if (field.id === 'embed-dim') {
                const url = embed('url'), model = embed('model');
                if (url && model) {
                    const picked = await context.ui.dialog.select({ title: field.title, options: [{ title: 'Detect automatically', description: `Ask ${url} for the output size of ${model}`, value: 'detect' }, { title: 'Enter manually', value: 'manual' }] });
                    if (picked === 'detect') {
                        const detected = await detectDimension(url, model, embed('api'));
                        value = detected || undefined;
                        if (value)
                            context.ui.toast.show({ message: `Detected vector size ${value}` });
                    }
                    else if (picked === 'manual') {
                        value = await context.ui.dialog.prompt({ title: field.title, description: field.description, value: embed('dimension') });
                    }
                    else
                        return;
                }
                else {
                    await context.ui.dialog.alert({ title: field.title, message: 'Set the embedding server address and model first, or enter the vector size manually.' });
                    value = await context.ui.dialog.prompt({ title: field.title, description: field.description, value: embed('dimension') });
                }
            }
            else {
                value = await context.ui.dialog.prompt({ title: field.title, description: field.description, placeholder: field.current() || undefined, value: field.current() || undefined });
            }
            if (value === undefined || !same(loc))
                return;
            const invalid = field.validate?.(value);
            if (invalid) {
                await context.ui.dialog.alert({ title: field.title, message: invalid });
                return;
            }
            // Setting a reranker address without a model would be rejected by the
            // engine, so ask for one now.
            if (field.id === 'rerank-url' && value && !rerank('model')) {
                const picked = await discoverModel('Reranker model', value, '');
                if (!picked) {
                    context.ui.toast.show({ message: 'A reranker model is required when an address is set', variant: 'warning' });
                    return;
                }
                companion.APEX_V2_RERANK_MODEL = picked;
            }
            const patch: Record<string, string | number | boolean> = {};
            const num = (v: string) => v === '' ? '' : Number(v);
            switch (field.id) {
                case 'auto':
                    patch.APEX_V2_AUTO = value === 'on' ? '1' : '0';
                    break;
                case 'semantic':
                    patch.APEX_V2_SEMANTIC = value === 'on' ? '1' : '0';
                    break;
                case 'ann':
                    patch.APEX_V2_ANN = value === 'on' ? '1' : '0';
                    break;
                case 'poll':
                    patch.APEX_V2_POLL_MS = num(value);
                    break;
                case 'excludes':
                    patch.APEX_V2_EXCLUDE = value.split(',').map(part => part.trim().replace(/\/+$/, '')).filter(Boolean).join(',');
                    break;
                case 'cache-keep':
                    patch.APEX_V2_CACHE_KEEP = num(value);
                    break;
                case 'cache-max-age':
                    patch.APEX_V2_CACHE_MAX_AGE_DAYS = num(value);
                    break;
                case 'embed-url':
                    patch.APEX_V2_EMBED_URL = normalizeEmbedUrl(value, embed('api'));
                    break;
                case 'embed-model':
                    patch.APEX_V2_EMBED_MODEL = value;
                    break;
                case 'embed-revision':
                    patch.APEX_V2_EMBED_REVISION = value;
                    break;
                case 'embed-dim':
                    patch.APEX_V2_EMBED_DIM = num(value);
                    break;
                case 'embed-api': {
                    patch.APEX_V2_EMBED_API = value;
                    // Keep the URL path consistent with the selected protocol.
                    const currentUrl = embed('url');
                    try {
                        const url = new URL(currentUrl);
                        if (url.pathname === '/api/embed' || url.pathname === '/v1/embeddings' || url.pathname === '/embed') {
                            url.pathname = value === 'openai' ? '/v1/embeddings' : value === 'tei' ? '/embed' : '/api/embed';
                            patch.APEX_V2_EMBED_URL = url.toString();
                        }
                    }
                    catch { /* no URL yet; nothing to keep in sync */ }
                    break;
                }
                case 'embed-batch':
                    patch.APEX_V2_BATCH = num(value);
                    break;
                case 'embed-max-vectors':
                    patch.APEX_V2_MAX_VECTORS = num(value);
                    break;
                case 'embed-doc-prefix':
                    patch.APEX_V2_DOC_PREFIX = value;
                    break;
                case 'embed-query-prefix':
                    patch.APEX_V2_QUERY_PREFIX = value;
                    break;
                case 'rerank-url':
                    patch.APEX_V2_RERANK_URL = value;
                    break;
                case 'rerank-model':
                    patch.APEX_V2_RERANK_MODEL = value;
                    break;
                case 'infer-device':
                    patch.APEX_V2_INFER_DEVICE = value;
                    break;
                case 'infer-timeout':
                    patch.APEX_V2_INFER_TIMEOUT_MS = Number(value);
                    break;
                case 'infer-fallback':
                    patch.APEX_V2_INFER_FALLBACK = value;
                    break;
                case 'infer-keep-alive':
                    patch.APEX_V2_INFER_KEEP_ALIVE = value;
                    break;
                case 'max-files':
                    patch.APEX_V2_MAX_FILES = Number(value);
                    break;
                case 'max-source-bytes':
                    patch.APEX_V2_MAX_SOURCE_BYTES = Number(value);
                    break;
                case 'max-lines':
                    patch.APEX_V2_MAX_LINES = Number(value);
                    break;
                case 'max-chunks':
                    patch.APEX_V2_MAX_CHUNKS = Number(value);
                    break;
                case 'semantic-files':
                    patch.APEX_V2_SEMANTIC_FILES = Number(value);
                    break;
                case 'semantic-bytes':
                    patch.APEX_V2_SEMANTIC_BYTES = Number(value);
                    break;
                case 'semantic-edges':
                    patch.APEX_V2_SEMANTIC_EDGES = Number(value);
                    break;
                case 'semantic-visits':
                    patch.APEX_V2_SEMANTIC_VISITS = Number(value);
                    break;
            }
            try {
                await applySetting({ ...patch, ...companion });
            }
            catch (error) {
                if (same(loc))
                    await context.ui.dialog.alert({ title: 'Apex settings', message: String((error as Error)?.message ?? error).slice(0, 800) });
            }
        };
        const searchPolicy = async () => {
            const p = searchPrefs();
            const action = await context.ui.dialog.select({ title: 'Apex search policy', options: [
                    { title: 'Default modes', description: p.modes.join(', '), value: 'modes' },
                    { title: 'Default scope', description: p.prefix || 'entire workspace', value: 'prefix' },
                    { title: 'Result limit', description: String(p.limit), value: 'limit' },
                    { title: 'Response character budget', description: String(p.maxChars), value: 'maxChars' },
                    { title: 'Graph expansion depth', description: String(p.depth), value: 'depth' },
                    { title: 'Reset search policy', value: 'reset' },
                ] });
            if (!action)
                return;
            if (action === 'reset') {
                updatePrefs(draft => { draft.search = { ...defaults.search }; });
                context.ui.toast.show({ message: 'Apex search policy reset' });
                return;
            }
            if (action === 'modes') {
                const picked = await context.ui.dialog.select({ title: 'Default retrieval modes', options: [...modes.map(m => ({ title: m, value: m })), { title: 'Compare lexical, dense and hybrid', value: 'compare' }] });
                if (!picked)
                    return;
                updatePrefs(draft => { draft.search.modes = picked === 'compare' ? ['lexical', 'dense', 'hybrid'] : [picked]; });
            }
            else if (action === 'prefix') {
                const value = await context.ui.dialog.prompt({ title: 'Default search scope', description: 'Repo-relative directory or file; blank for the workspace.', value: p.prefix });
                if (value === undefined)
                    return;
                updatePrefs(draft => { draft.search.prefix = value.trim(); });
            }
            else if (action === 'limit') {
                const value = await context.ui.dialog.prompt({ title: 'Result limit', description: '1-20', value: String(p.limit) });
                const invalid = value === undefined ? null : positiveInt(1, 20)(value);
                if (value === undefined)
                    return;
                if (invalid) {
                    await context.ui.dialog.alert({ title: 'Result limit', message: invalid });
                    return;
                }
                updatePrefs(draft => { draft.search.limit = Number(value); });
            }
            else if (action === 'maxChars') {
                const value = await context.ui.dialog.prompt({ title: 'Response character budget', description: '1500-40000', value: String(p.maxChars) });
                const invalid = value === undefined ? null : positiveInt(1500, 40000)(value);
                if (value === undefined)
                    return;
                if (invalid) {
                    await context.ui.dialog.alert({ title: 'Response budget', message: invalid });
                    return;
                }
                updatePrefs(draft => { draft.search.maxChars = Number(value); });
            }
            else if (action === 'depth') {
                const value = await context.ui.dialog.prompt({ title: 'Graph expansion depth', description: '1-3', value: String(p.depth) });
                const invalid = value === undefined ? null : positiveInt(1, 3)(value);
                if (value === undefined)
                    return;
                if (invalid) {
                    await context.ui.dialog.alert({ title: 'Graph depth', message: invalid });
                    return;
                }
                updatePrefs(draft => { draft.search.depth = Number(value); });
            }
            context.ui.toast.show({ message: 'Apex search policy saved' });
        };
        const control = async (action: 'pause' | 'resume' | 'rebuild' | 'refresh' | 'reclassify' | 'reindex') => {
            try {
                const loc = requireLocation();
                if (action === 'rebuild' && !await context.ui.dialog.confirm({ title: 'Rebuild this workspace index?', message: 'Deletes only this Apex V2 index and its local embeddings, then reindexes. Source files and V1 data are unchanged.', label: { confirm: 'Rebuild', cancel: 'Cancel' } }))
                    return;
                if (!same(loc))
                    return;
                const result = await api().control({ action }, options(loc, 20000)) as Status;
                remember(loc, result);
                if (same(loc))
                    context.ui.toast.show({ message: `Apex ${action} accepted`, variant: 'success' });
            }
            catch {
                context.ui.toast.show({ message: `Apex ${action} unavailable or busy`, variant: 'warning' });
            }
        };
        const inspectHit = async (loc: Location, picked: Result, responses: SearchResponse[]) => {
            if (!picked || !same(loc))
                return;
            await context.ui.dialog.alert({ title: `${picked.path}:${picked.startLine}-${picked.endLine}`, message: [`${picked.parser} · SHA256 ${picked.hash.slice(0, 16)} · ${picked.channels.join(', ')}`, picked.truncated ? 'Snippet truncated; verify source before editing.' : 'Source verified at retrieval time.', picked.code, ...responses.flatMap(r => r.notes.map(n => `${r.mode}: ${n}`))].join('\n\n') });
        };
        const search = async () => {
            let loc: Location;
            try {
                loc = requireLocation();
            }
            catch {
                context.ui.toast.show({ message: 'Apex session location unavailable' });
                return;
            }
            const p = searchPrefs();
            const query = await context.ui.dialog.prompt({ title: 'Apex search laboratory', placeholder: 'Symbol, quoted error, or coding task', value: '' });
            if (!query?.trim() || !same(loc))
                return;
            const prefix = await context.ui.dialog.prompt({ title: 'Optional directory/file scope', description: 'Leave blank for the entire workspace.', placeholder: 'src/auth', value: p.prefix });
            if (prefix === undefined || !same(loc))
                return;
            const mode = await context.ui.dialog.select({ title: 'Retrieval mode', current: p.modes.length === 1 ? p.modes[0] : 'compare', options: [...modes.map(value => ({ title: value, value })), { title: 'Compare lexical, dense and hybrid', value: 'compare' }] });
            if (!mode || !same(loc))
                return;
            try {
                const selected = mode === 'compare' ? ['lexical', 'dense', 'hybrid'] : [mode];
                const responses: SearchResponse[] = [];
                for (const m of selected) {
                    if (!same(loc))
                        return;
                    responses.push(await api().search({ query, mode: m, limit: p.limit, maxChars: p.maxChars, depth: p.depth, ...(prefix.trim() ? { prefix: prefix.trim() } : {}) }, options(loc, 75000)) as SearchResponse);
                }
                if (!same(loc))
                    return;
                const hits = responses.flatMap(r => r.results.map((v, i) => ({ title: `${r.mode} #${i + 1} ${v.path}:${v.startLine}-${v.endLine}`, description: `${v.symbol || v.parser} · ${v.channels.join(', ')}${v.relationship ? ` · ${v.relationship.reason}` : ''}`, value: v })));
                if (!hits.length) {
                    await context.ui.dialog.alert({ title: 'Apex search', message: responses.flatMap(r => r.notes.map(n => `${r.mode}: ${n}`)).join('\n') || 'No results' });
                    return;
                }
                const picked = await context.ui.dialog.select({ title: 'Search results — choose source to inspect', options: hits });
                if (picked)
                    await inspectHit(loc, picked, responses);
            }
            catch {
                if (same(loc))
                    await context.ui.dialog.alert({ title: 'Apex search', message: 'Search unavailable or cancelled. Check index status.' });
            }
        };
        const outline = async () => {
            let loc: Location;
            try {
                loc = requireLocation();
            }
            catch {
                context.ui.toast.show({ message: 'Apex session location unavailable' });
                return;
            }
            const target = await context.ui.dialog.prompt({ title: 'Apex outline', description: 'File path for symbols, or blank for the workspace inventory.', placeholder: 'src/indexer.ts', value: '' });
            if (target === undefined || !same(loc))
                return;
            try {
                const result = await api().outline({ ...(target.trim() ? { path: target.trim() } : {}) }, options(loc, 30000)) as { path?: string; file?: Record<string, unknown>; chunks?: number; symbols?: { name: string; kind: string; start: number }[]; imports?: { spec: string }[]; files?: { path: string; parser: string; lines: number; symbols: { name: string; kind: string; start: number }[] }[]; truncated?: boolean; note?: string };
                const lines = result.path
                    ? [`${result.path} · ${result.chunks ?? 0} chunks · ${result.file?.parser ?? 'unknown'} · ${result.file?.lines ?? 0} lines`, ...(result.symbols ?? []).map(s => `${String(s.start).padStart(5)} ${s.kind.padEnd(10)} ${s.name}`), ...(result.imports ?? []).map(i => `import ${i.spec}`)]
                    : [...(result.files ?? []).map(f => `${f.path} · ${f.parser} · ${f.lines} lines · ${f.symbols.length ? f.symbols.map(s => s.name).slice(0, 6).join(', ') : 'no symbols'}`), ...(result.truncated ? ['… truncated; narrow with a prefix'] : [])];
                await context.ui.dialog.alert({ title: result.path ? 'Apex file outline' : 'Apex workspace outline', message: [...lines, result.note ?? ''].join('\n') });
            }
            catch {
                if (same(loc))
                    await context.ui.dialog.alert({ title: 'Apex outline', message: 'Outline unavailable. Refresh the index and retry.' });
            }
        };
        const showModelStatus = async () => {
            let loc: Location;
            try {
                loc = requireLocation();
            }
            catch {
                context.ui.toast.show({ message: 'Apex session location unavailable' });
                return;
            }
            try {
                const r = await api().modelStatus({}, options(loc, 30000)) as { configured?: boolean; ready?: boolean; mode?: string; checks?: { kind: string; model: string; url: string; present: boolean; reachable: boolean }[]; commands?: string[]; note?: string };
                const lines = [
                    r.configured ? `Mode: ${r.mode ?? 'unknown'}` : 'Mode: lexical (no inference configured)',
                    ...(r.checks ?? []).map(c => `${c.present ? 'OK' : 'MISSING'} ${c.kind}: ${c.model} at ${c.url}${c.reachable ? '' : ' (endpoint unreachable)'}`),
                    ...(r.commands ?? []).map(c => `$ ${c}`),
                    r.note ?? '',
                ].filter(Boolean);
                await context.ui.dialog.alert({ title: 'Apex model readiness', message: lines.join('\n') });
            }
            catch {
                if (same(loc))
                    await context.ui.dialog.alert({ title: 'Apex model readiness', message: 'Model readiness unavailable. Check the index status and retry.' });
            }
        };
        const menu = async () => {
            const loc = location();
            if (!loc)
                return;
            const s = statusFor(loc);
            const action = await context.ui.dialog.select({ title: `Apex indexing | ${s.phase ?? 'unknown'}`, options: [
                    { title: 'Overview and diagnostics', value: 'overview' },
                    { title: 'Search laboratory', value: 'search', description: searchSummary(searchPrefs()) },
                    { title: 'Search policy', value: 'policy' },
                    { title: 'Outline file or workspace', value: 'outline' },
                    { title: 'Index and inference settings', value: 'settings' },
                    { title: 'Model readiness / download', value: 'models' },
                    { title: 'Reclassify changed parsers', value: 'reclassify', description: 'Re-run parser/grammar classification and reprocess only files whose structure changed. Preserves unchanged chunks/vectors.' },
                    { title: 'Reindex workspace (rebuild derived indexes)', value: 'reindex', description: 'Force a full re-parse and rebuild semantic/ANN indexes, reusing embeddings for unchanged chunks.' },
                    { title: 'Refresh index (full rescan)', value: 'refresh', disabled: s.paused },
                    { title: 'Pause background indexing', value: 'pause', disabled: s.paused },
                    { title: 'Resume and reconcile', value: 'resume', disabled: !s.paused },
                    { title: 'Rebuild this workspace index', value: 'rebuild' },
                ] });
            if (!same(loc))
                return;
            if (action === 'search')
                await search();
            else if (action === 'policy')
                await searchPolicy();
            else if (action === 'outline')
                await outline();
            else if (action === 'settings')
                await settingsEditor();
            else if (action === 'models')
                await showModelStatus();
            else if (action === 'reclassify' || action === 'reindex')
                await control(action);
            else if (action === 'overview')
                await context.ui.dialog.alert({ title: 'Apex diagnostics', message: [compact(s), ...diagnostic(s), searchSummary(searchPrefs())].join('\n') });
            else if (action === 'pause' || action === 'resume' || action === 'rebuild' || action === 'refresh')
                await control(action);
        };
        const show = async () => { if (!context.ui.panel.open('apex-indexing', { presentation: 'fullscreen' }))
            await menu(); };
        context.keymap.layer(() => ({ mode: 'global', commands: [
                { id: 'apex.indexing', title: 'Apex index manager', group: 'Apex', palette: true, slash: { name: 'indexing', aliases: ['apex-indexing'] }, run: show },
                { id: 'apex.controls', title: 'Apex index controls', group: 'Apex', palette: true, slash: { name: 'apex-controls' }, run: menu },
                { id: 'apex.settings', title: 'Apex index and inference settings', group: 'Apex', palette: true, slash: { name: 'apex-settings' }, run: settingsEditor },
                { id: 'apex.policy', title: 'Apex search policy', group: 'Apex', palette: true, slash: { name: 'apex-policy' }, run: searchPolicy },
                { id: 'apex.refresh', title: 'Refresh Apex index', group: 'Apex', palette: true, slash: { name: 'apex-refresh' }, run: () => control('refresh') },
                { id: 'apex.models', title: 'Apex model readiness / download', group: 'Apex', palette: true, slash: { name: 'apex-models' }, run: showModelStatus },
                { id: 'apex.reclassify', title: 'Reclassify Apex index', group: 'Apex', palette: true, slash: { name: 'apex-reclassify' }, run: () => control('reclassify') },
                { id: 'apex.reindex', title: 'Reindex Apex workspace', group: 'Apex', palette: true, slash: { name: 'apex-reindex' }, run: () => control('reindex') },
                { id: 'apex.search', title: 'Search Apex index', group: 'Apex', palette: true, slash: { name: 'apex-search' }, run: search },
                { id: 'apex.outline', title: 'Outline Apex index', group: 'Apex', palette: true, slash: { name: 'apex-outline' }, run: outline },
                { id: 'apex.close', title: 'Close Apex index panel', group: 'Apex', palette: true, slash: { name: 'apex-index-close' }, run: () => context.ui.panel.close() },
                { id: 'apex.toggle', title: 'Open Apex index side panel', group: 'Apex', palette: true, slash: { name: 'apex-index-toggle' }, run: () => { context.ui.panel.open('apex-indexing', { presentation: 'panel' }); } },
            ] }));
        return () => { disposed = true; lifetime.abort(); clearInterval(timer); panel(); sidebar(); footer(); home(); };
    },
});
