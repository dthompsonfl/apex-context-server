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
type Settings = {
    auto: boolean;
    pollMs: number;
    semantic: boolean;
    excludes: string[];
    dense: boolean;
    embed: EmbedSettings | null;
    rerank: {
        model: string;
        url: string;
    } | null;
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
const defaults: Preferences = { search: { modes: ['auto'], prefix: '', limit: 8, maxChars: 12000, depth: 1 } };
const key = (loc: LocationKey | undefined) => loc ? JSON.stringify([loc.directory, loc.workspaceID ?? null]) : '';
const waiting: Status = { phase: 'connecting' };
const progress = (s: Status) => s.phase === 'parsing' && s.discovered ? `${s.processed ?? 0}/${s.discovered} files` : s.phase === 'embedding' ? `${s.vectors ?? 0}/${s.chunks ?? 0} chunks` : '';
const compact = (s: Status) => `Apex: ${s.phase ?? 'unknown'}${progress(s) ? ` · ${progress(s)}` : ''}${s.paused ? ' · paused' : ''}`;
const details = (s: Status) => [
    `Files ${s.files ?? 0} · Chunks ${s.chunks ?? 0} · Symbols ${s.symbols ?? 0}`,
    `Compiler edges ${s.edges ?? 0} · Compiler ${s.semantic ?? 'unknown'}`,
    `Vectors ${s.vectors ?? 0}/${s.chunks ?? 0} · Dense ${s.embedding ?? 'unknown'}`,
    `Watcher ${s.watcher ?? 'unknown'} · Dirty ${s.dirtyFiles ?? 0}`,
];
const diagnostic = (s: Status) => [
    ...details(s), `Workspace: ${s.root ?? 'unknown'}`, `Git: ${s.revision ?? 'unknown'}`,
    `Last reconcile: ${s.updatedAt ?? 'never'} (${s.refreshKind ?? 'unknown'})`, `Last full scan: ${s.lastFullAt ?? 'never'}`,
    `Changed/deleted/skipped: ${s.changed ?? 0}/${s.deleted ?? 0}/${s.skipped ?? 0}`,
    `Fallback files: ${s.fallbackFiles ?? 0} · Parse issues: ${s.parseErrors ?? 0}`,
    `Embedding: ${s.embeddingModel ?? 'off'} · Reranker: ${s.reranker ?? 'off'}`,
    `Embedding profile: ${s.embeddingProfile?.slice(0, 12) ?? 'none'}`,
    `Last search: ${s.lastSearch ? `${s.lastSearch.mode} ${s.lastSearch.elapsedMs}ms · ${s.lastSearch.results} results · ${s.lastSearch.stale} stale` : 'none'}`,
    `Watcher/poll: ${s.settings ? (s.settings.auto ? `auto · every ${s.settings.pollMs}ms` : 'manual only') : 'unknown'} · Compiler graph ${s.settings?.semantic === false ? 'off' : 'on'}`,
    ...(s.semanticReason ? [s.semanticReason] : []), ...(s.error ? [s.error] : []),
];
const searchSummary = (p: SearchPrefs) => `Search: ${p.modes.join('+')} · limit ${p.limit} · ${p.maxChars} chars · depth ${p.depth}${p.prefix ? ` · scope ${p.prefix}` : ''}`;
const positiveInt = (min: number, max: number) => (value: string) => { const n = Number(value); return Number.isInteger(n) && n >= min && n <= max ? null : `Enter an integer from ${min} to ${max}`; };
const loopback = (value: string) => {
    if (!value)
        return null;
    try {
        const url = new URL(value);
        return url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname) ? null : 'Use an explicit http:// loopback URL (127.0.0.1 or [::1])';
    }
    catch {
        return 'Enter a valid URL such as http://127.0.0.1:11434/api/embed';
    }
};
const booleanText = (value: boolean) => value ? 'on' : 'off';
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
            remember(loc, { phase: 'unavailable', error: 'Apex server not reachable at this location' });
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
            const fields: EditableSetting[] = [
                { id: 'auto', title: 'Automatic watcher and polling', description: 'Disable to index only on manual refresh.', kind: 'boolean', current: () => booleanText(s.auto) },
                { id: 'poll', title: 'Full reconciliation interval', description: 'Milliseconds between full filesystem reconciliations (1000-120000).', kind: 'number', current: () => String(s.pollMs), validate: positiveInt(1000, 120000) },
                { id: 'semantic', title: 'Compiler relationship graph', description: 'Disable to keep syntax and lexical retrieval only.', kind: 'boolean', current: () => booleanText(s.semantic) },
                { id: 'excludes', title: 'Excluded paths', description: 'Comma-separated repo-relative prefixes.', kind: 'list', current: () => s.excludes.join(', ') },
                { id: 'embed-model', title: 'Embedding model', description: 'Exact local model ID; leave blank to disable dense retrieval.', kind: 'text', current: () => s.embed?.model ?? '' },
                { id: 'embed-revision', title: 'Embedding revision', description: 'Immutable weights revision; required when a model is set.', kind: 'text', current: () => s.embed?.revision ?? '' },
                { id: 'embed-dim', title: 'Embedding dimensions', description: 'Actual output dimension of the model (1-4096).', kind: 'number', current: () => s.embed ? String(s.embed.dimension) : '', validate: value => value ? positiveInt(1, 4096)(value) : null },
                { id: 'embed-url', title: 'Embedding endpoint', description: 'Explicit loopback HTTP URL.', kind: 'text', current: () => s.embed?.url ?? '', validate: loopback },
                { id: 'rerank-url', title: 'Reranker endpoint', description: 'Optional loopback URL; leave blank to disable reranking.', kind: 'text', current: () => s.rerank?.url ?? '', validate: loopback },
                { id: 'rerank-model', title: 'Reranker model', description: 'Required when a reranker endpoint is set.', kind: 'text', current: () => s.rerank?.model ?? '' },
                { id: 'max-files', title: 'Workspace file budget', description: `Indexing stops at this many files (current cap ${s.limits.files}).`, kind: 'number', current: () => String(s.limits.files), validate: positiveInt(100, 200000) },
                { id: 'max-lines', title: 'Indexed line budget', description: 'Total source lines allowed in the index.', kind: 'number', current: () => String(s.limits.lines), validate: positiveInt(10000, 5000000) },
                { id: 'semantic-files', title: 'Compiler corpus file budget', description: 'Maximum TS/JS files in the compiler graph.', kind: 'number', current: () => String(s.semanticLimits.files), validate: positiveInt(100, 20000) },
            ];
            const action = await context.ui.dialog.select({ title: 'Apex settings', options: [
                    ...fields.map(f => ({ title: f.title, description: `${f.current() || 'unset'} · ${f.description}`, value: f.id })),
                    { title: 'Reset all TUI overrides', description: 'Return to the host/plugin configuration.', value: 'reset' },
                ] });
            if (!action || !same(loc))
                return;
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
            if (field.kind === 'boolean') {
                const picked = await context.ui.dialog.select({ title: field.title, options: [{ title: 'On', value: 'on' }, { title: 'Off', value: 'off' }] });
                value = picked;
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
            const patch: Record<string, string | number | boolean> = {};
            switch (field.id) {
                case 'auto':
                case 'semantic':
                    patch[field.id === 'auto' ? 'APEX_V2_AUTO' : 'APEX_V2_SEMANTIC'] = value === 'on' ? '1' : '0';
                    break;
                case 'poll':
                    patch.APEX_V2_POLL_MS = Number(value);
                    break;
                case 'excludes':
                    patch.APEX_V2_EXCLUDE = value;
                    break;
                case 'embed-model':
                    patch.APEX_V2_EMBED_MODEL = value;
                    break;
                case 'embed-revision':
                    patch.APEX_V2_EMBED_REVISION = value;
                    break;
                case 'embed-dim':
                    patch.APEX_V2_EMBED_DIM = value;
                    break;
                case 'embed-url':
                    patch.APEX_V2_EMBED_URL = value;
                    break;
                case 'rerank-url':
                    patch.APEX_V2_RERANK_URL = value;
                    break;
                case 'rerank-model':
                    patch.APEX_V2_RERANK_MODEL = value;
                    break;
                case 'max-files':
                    patch.APEX_V2_MAX_FILES = Number(value);
                    break;
                case 'max-lines':
                    patch.APEX_V2_MAX_LINES = Number(value);
                    break;
                case 'semantic-files':
                    patch.APEX_V2_SEMANTIC_FILES = Number(value);
                    break;
            }
            try {
                await applySetting(patch);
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
        const control = async (action: 'pause' | 'resume' | 'rebuild' | 'refresh') => {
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
                    { title: 'Refresh changed files', value: 'refresh', disabled: s.paused },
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
                { id: 'apex.search', title: 'Search Apex index', group: 'Apex', palette: true, slash: { name: 'apex-search' }, run: search },
                { id: 'apex.outline', title: 'Outline Apex index', group: 'Apex', palette: true, slash: { name: 'apex-outline' }, run: outline },
                { id: 'apex.close', title: 'Close Apex index panel', group: 'Apex', palette: true, slash: { name: 'apex-index-close' }, run: () => context.ui.panel.close() },
                { id: 'apex.toggle', title: 'Open Apex index side panel', group: 'Apex', palette: true, slash: { name: 'apex-index-toggle' }, run: () => { context.ui.panel.open('apex-indexing', { presentation: 'panel' }); } },
            ] }));
        return () => { disposed = true; lifetime.abort(); clearInterval(timer); panel(); sidebar(); footer(); home(); };
    },
});
