#!/usr/bin/env node
import { ApexIndex } from './engine/index.mjs';
import { configFromEnv } from './engine/inference.mjs';
import { redact } from './engine/policy.mjs';
const [command = 'status', root = process.cwd(), query, mode = 'auto'] = process.argv.slice(2);
const ctrl = new AbortController();
let index;
process.once('SIGINT', () => ctrl.abort());
process.once('SIGTERM', () => ctrl.abort());
try {
    if (!['status', 'refresh', 'search', 'map', 'outline', 'refactor'].includes(command))
        throw new Error('Usage: node cli.mjs status|refresh|map [root] | search [root] [query] [mode] | outline [root] [path] | refactor [root] [symbol]');
    index = await ApexIndex.open(root, configFromEnv({ ...process.env, APEX_V2_AUTO: '0' }));
    const abort = () => void index.close();
    ctrl.signal.addEventListener('abort', abort, { once: true });
    if (command !== 'status')
        await index.refresh();
    const result = command === 'search' ? await index.search({ query, mode }, ctrl.signal)
        : command === 'map' ? await index.map({}, ctrl.signal)
            : command === 'outline' ? await index.outline(query ? { path: query } : {}, ctrl.signal)
                : command === 'refactor' ? await index.refactor({ symbol: query }, ctrl.signal)
                    : index.status();
    console.log(JSON.stringify(result, null, 2));
    ctrl.signal.removeEventListener('abort', abort);
}
catch (e) {
    console.error(redact(String(e?.message ?? e)).slice(0, 500));
    process.exitCode = 1;
}
finally {
    await index?.close();
}
