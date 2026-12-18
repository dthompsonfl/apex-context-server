import { Rpc } from '@opencode/plugin/rpc';
export const empty = { type: 'object', additionalProperties: false } as const;
export const searchInput = {
    type: 'object', properties: {
        query: { type: 'string', minLength: 1, maxLength: 512 },
        mode: { type: 'string', enum: ['auto', 'lexical', 'dense', 'hybrid', 'symbol', 'trace', 'impact', 'context', 'literal'] },
        limit: { type: 'integer', minimum: 1, maximum: 20 },
        prefix: { type: 'string', maxLength: 512 },
        maxChars: { type: 'integer', minimum: 1500, maximum: 40000 },
        depth: { type: 'integer', minimum: 1, maximum: 3 },
    }, required: ['query'], additionalProperties: false,
} as const;
export const outlineInput = {
    type: 'object', properties: {
        path: { type: 'string', maxLength: 512 },
        prefix: { type: 'string', maxLength: 512 },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
    }, additionalProperties: false,
} as const;
export const refactorInput = {
    type: 'object', properties: {
        symbol: { type: 'string', minLength: 1, maxLength: 512 },
        prefix: { type: 'string', maxLength: 512 },
        limit: { type: 'integer', minimum: 1, maximum: 20 },
    }, required: ['symbol'], additionalProperties: false,
} as const;
export const settingsInput = {
    type: 'object', properties: {
        patch: { type: 'object', additionalProperties: true },
        reset: { type: 'boolean' },
    }, additionalProperties: false,
} as const;
export const discoverInput = {
    type: 'object', properties: {
        url: { type: 'string', minLength: 1, maxLength: 2048 },
    }, required: ['url'], additionalProperties: false,
} as const;
export const probeInput = {
    type: 'object', properties: {
        url: { type: 'string', minLength: 1, maxLength: 2048 },
        api: { type: 'string', enum: ['ollama', 'openai'] },
        model: { type: 'string', minLength: 1, maxLength: 2048 },
    }, required: ['url', 'model'], additionalProperties: false,
} as const;
export const ApexRPC = Rpc.define({
    id: 'apex.code.index',
    methods: {
        status: { input: empty, output: { type: 'object', additionalProperties: true } },
        refresh: { input: empty, output: { type: 'object', additionalProperties: true } },
        control: { input: { type: 'object', properties: { action: { type: 'string', enum: ['pause', 'resume', 'rebuild', 'refresh', 'reclassify', 'reindex'] } }, required: ['action'], additionalProperties: false }, output: { type: 'object', additionalProperties: true } },
        settings: { input: settingsInput, output: { type: 'object', additionalProperties: true } },
        models: { input: discoverInput, output: { type: 'object', additionalProperties: true } },
        modelStatus: { input: empty, output: { type: 'object', additionalProperties: true } },
        probe: { input: probeInput, output: { type: 'object', additionalProperties: true } },
        search: { input: searchInput, output: { type: 'object', additionalProperties: true } },
        outline: { input: outlineInput, output: { type: 'object', additionalProperties: true } },
        refactor: { input: refactorInput, output: { type: 'object', additionalProperties: true } },
    }, events: { updated: { schema: { type: 'object', additionalProperties: true } } },
});
