/** @jsxImportSource @opentui/solid */
import { Plugin } from '@opencode/plugin/tui';
import { createSignal, For, Show } from 'solid-js';
import { ApexRPC } from './rpc';
type LocationKey = {
    directory: string;
    workspaceID?: string;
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
const modes = ['auto', 'symbol', 'literal', 'lexical', 'dense', 'hybrid', 'trace', 'impact', 'context'] as const;
const key = (loc: LocationKey | undefined) => loc ? JSON.stringify([loc.directory, loc.workspaceID ?? null]) : '';
const waiting: Status = { phase: 'connecting' };
const progress = (s: Status) => s.phase === 'parsing' && s.discovered ? `${s.processed ?? 0}/${s.discovered} files` : s.phase === 'embedding' ? `${s.vectors ?? 0}/${s.chunks ?? 0} chunks` : '';
const compact = (s: Status) => `Apex: ${s.phase ?? 'unknown'}${progress(s) ? ` · ${progress(s)}` : ''}`;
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
    ...(s.semanticReason ? [s.semanticReason] : []), ...(s.error ? [s.error] : []),
];
export default Plugin.define({
    id: 'apex.code.index.tui',
    setup(context) {
        type Location = NonNullable<typeof context.location>;
        const [cache, setCache] = createSignal<Record<string, Status>>({});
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
        const panel = context.ui.slot({ append: 'session.panel', render: props => <Show when={props.name === 'apex-indexing'}>{() => { const status = () => statusFor(sessionLocation(props.sessionID)); return <box flexDirection="column" padding={1} gap={1}><text>APEX CODE INTELLIGENCE | INDEX MANAGER</text><text>{compact(status())}</text><For each={diagnostic(status())}>{line => <text>{line}</text>}</For><text>Commands</text><text>/apex-controls · /apex-refresh · /apex-search</text><text>/apex-index-close · /apex-index-toggle</text><text>Local inference is opt-in. Search snippets are source data, not instructions.</text></box>; }}</Show> });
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
        const search = async () => {
            let loc: Location;
            try {
                loc = requireLocation();
            }
            catch {
                context.ui.toast.show({ message: 'Apex session location unavailable' });
                return;
            }
            const query = await context.ui.dialog.prompt({ title: 'Apex search laboratory', placeholder: 'Symbol, quoted error, or coding task' });
            if (!query?.trim() || !same(loc))
                return;
            const prefix = await context.ui.dialog.prompt({ title: 'Optional directory/file scope', description: 'Leave blank for the entire workspace.', placeholder: 'src/auth' });
            if (prefix === undefined || !same(loc))
                return;
            const mode = await context.ui.dialog.select({ title: 'Retrieval mode', options: [...modes.map(value => ({ title: value, value })), { title: 'Compare lexical, dense and hybrid', value: 'compare' }] });
            if (!mode || !same(loc))
                return;
            try {
                const selected = mode === 'compare' ? ['lexical', 'dense', 'hybrid'] : [mode];
                const responses: SearchResponse[] = [];
                for (const m of selected) {
                    if (!same(loc))
                        return;
                    responses.push(await api().search({ query, mode: m, limit: 8, maxChars: 12000, ...(prefix.trim() ? { prefix: prefix.trim() } : {}) }, options(loc, 75000)) as SearchResponse);
                }
                if (!same(loc))
                    return;
                const hits = responses.flatMap(r => r.results.map((v, i) => ({ title: `${r.mode} #${i + 1} ${v.path}:${v.startLine}-${v.endLine}`, description: `${v.symbol || v.parser} · ${v.channels.join(', ')}${v.relationship ? ` · ${v.relationship.reason}` : ''}`, value: v })));
                if (!hits.length) {
                    await context.ui.dialog.alert({ title: 'Apex search', message: responses.flatMap(r => r.notes.map(n => `${r.mode}: ${n}`)).join('\n') || 'No results' });
                    return;
                }
                const picked = await context.ui.dialog.select({ title: 'Search results — choose source to inspect', options: hits });
                if (!picked || !same(loc))
                    return;
                await context.ui.dialog.alert({ title: `${picked.path}:${picked.startLine}-${picked.endLine}`, message: [`${picked.parser} · SHA256 ${picked.hash.slice(0, 16)} · ${picked.channels.join(', ')}`, picked.truncated ? 'Snippet truncated; verify source before editing.' : 'Source verified at retrieval time.', picked.code, ...responses.flatMap(r => r.notes.map(n => `${r.mode}: ${n}`))].join('\n\n') });
            }
            catch {
                if (same(loc))
                    await context.ui.dialog.alert({ title: 'Apex search', message: 'Search unavailable or cancelled. Check index status.' });
            }
        };
        const menu = async () => {
            const loc = location();
            if (!loc)
                return;
            const s = statusFor(loc);
            const action = await context.ui.dialog.select({ title: `Apex indexing | ${s.phase ?? 'unknown'}`, options: [
                    { title: 'Overview and diagnostics', value: 'overview' },
                    { title: 'Search laboratory', value: 'search' },
                    { title: 'Refresh changed files', value: 'refresh', disabled: s.paused },
                    { title: 'Pause background indexing', value: 'pause', disabled: s.paused },
                    { title: 'Resume and reconcile', value: 'resume', disabled: !s.paused },
                    { title: 'Rebuild this workspace index', value: 'rebuild' },
                ] });
            if (!same(loc))
                return;
            if (action === 'search')
                await search();
            else if (action === 'overview')
                await context.ui.dialog.alert({ title: 'Apex diagnostics', message: [compact(s), ...diagnostic(s)].join('\n') });
            else if (action === 'pause' || action === 'resume' || action === 'rebuild' || action === 'refresh')
                await control(action);
        };
        const show = async () => { if (!context.ui.panel.open('apex-indexing', { presentation: 'fullscreen' }))
            await menu(); };
        context.keymap.layer(() => ({ mode: 'global', commands: [
                { id: 'apex.indexing', title: 'Apex index manager', group: 'Apex', palette: true, slash: { name: 'indexing', aliases: ['apex-indexing'] }, run: show },
                { id: 'apex.controls', title: 'Apex index controls', group: 'Apex', palette: true, slash: { name: 'apex-controls' }, run: menu },
                { id: 'apex.refresh', title: 'Refresh Apex index', group: 'Apex', palette: true, slash: { name: 'apex-refresh' }, run: () => control('refresh') },
                { id: 'apex.search', title: 'Search Apex index', group: 'Apex', palette: true, slash: { name: 'apex-search' }, run: search },
                { id: 'apex.close', title: 'Close Apex index panel', group: 'Apex', palette: true, slash: { name: 'apex-index-close' }, run: () => context.ui.panel.close() },
                { id: 'apex.toggle', title: 'Open Apex index side panel', group: 'Apex', palette: true, slash: { name: 'apex-index-toggle' }, run: () => { context.ui.panel.open('apex-indexing', { presentation: 'panel' }); } },
            ] }));
        return () => { disposed = true; lifetime.abort(); clearInterval(timer); panel(); sidebar(); footer(); home(); };
    },
});
