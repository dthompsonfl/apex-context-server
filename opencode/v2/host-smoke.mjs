#!/usr/bin/env node
// Real OpenCode host, deterministic loopback provider. No paid model or user config.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
const exec = promisify(execFile), plugin = await realpath(fileURLToPath(new URL('.', import.meta.url)));
const cli = process.env.OPENCODE_BIN ?? 'opencode', temp = await mkdtemp(path.join(os.tmpdir(), 'apex-native-host-')), workspace = path.join(temp, 'workspace'), home = path.join(temp, 'home'), global = path.join(temp, 'global');
let server, attempts = 0, stage = 'symbol', verifiedSymbol = false, verifiedContext = false;
const observations = [];
async function run(cmd, args, env, timeout = 120000) { const p = exec(cmd, args, { cwd: workspace, env, timeout, maxBuffer: 6 * 1024 * 1024 }); p.child.stdin.end(); return p; }
try {
    await mkdir(workspace);
    await mkdir(home);
    await mkdir(global);
    await mkdir(path.join(workspace, 'src'));
    await writeFile(path.join(workspace, 'src/probe.ts'), 'export function apexNativeProbe() { return "APEX_NATIVE_7281"; }\n');
    await writeFile(path.join(workspace, 'src/consumer.ts'), "import { apexNativeProbe } from './probe';\nexport function consumeProbe() { return apexNativeProbe(); }\n");
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([k, v]) => typeof v === 'string' && ['PATH', 'SYSTEMROOT', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL'].includes(k)));
    const env = { ...inherited, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(temp, 'xdg-config'), XDG_DATA_HOME: path.join(temp, 'xdg-data'), XDG_CACHE_HOME: path.join(temp, 'xdg-cache'), OPENCODE_CONFIG_DIR: global, OPENCODE_CONFIG: path.join(workspace, 'opencode.json'), OPENCODE_DISABLE_AUTOUPDATE: 'true', APEX_V2_AUTO: '0', CI: 'true', NO_COLOR: '1', TERM: 'dumb' };
    await run('git', ['init', '-q'], env, 10000);
    const version = (await run(cli, ['--version'], env, 10000)).stdout.trim();
    const normalizedVersion = version.replace(/^opencode\s+/i, '').replace(/^v/i, '');
    assert.ok(['2.4.6', '2.5.0', '2.5.1', '2.6.3'].includes(normalizedVersion), `Host smoke requires a verified OpenCode host (2.4.6, 2.5.0, 2.5.1 or 2.6.3), found ${version}`);
    server = createServer(async (req, res) => {
        try {
            if (req.method === 'GET' && req.url?.endsWith('/models')) {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ object: 'list', data: [{ id: 'fixture', object: 'model', owned_by: 'apex' }] }));
                return;
            }
            if (req.method !== 'POST' || !req.url?.includes('/chat/completions')) {
                res.writeHead(404);
                res.end();
                return;
            }
            let raw = '';
            for await (const part of req) {
                raw += part;
                if (raw.length > 2000000)
                    throw new Error('Provider input too large');
            }
            const body = JSON.parse(raw), names = (body.tools ?? []).map(t => t.function?.name ?? t.name).filter(Boolean), messages = body.messages ?? [];
            const toolText = JSON.stringify(messages.filter(m => m.role === 'tool'));
            let tool, args;
            if (names.length) {
                observations.push({ stage, names });
                if (stage === 'symbol' && toolText.includes('src/probe.ts') && toolText.includes('APEX_NATIVE_7281')) {
                    verifiedSymbol = true;
                    stage = 'context';
                    attempts = 0;
                }
                if (stage === 'context' && toolText.includes('src/consumer.ts') && toolText.includes('consumeProbe')) {
                    verifiedContext = true;
                    stage = 'done';
                }
                if (stage !== 'done') {
                    const expected = stage === 'symbol' ? 'apex_symbol' : 'apex_context';
                    tool = names.find(n => n === expected || n.endsWith('.' + expected) || n.endsWith('_' + expected));
                    if (!tool)
                        throw new Error(`Native ${expected} not advertised: ${names.join(', ')}`);
                    if (++attempts > 6)
                        throw new Error(`Real native ${expected} result not received`);
                    if (attempts > 1)
                        await sleep(500);
                    args = stage === 'symbol' ? { query: 'apexNativeProbe', limit: 5 } : { query: 'consumeProbe', limit: 10 };
                }
            }
            const id = 'chatcmpl-' + observations.length + '-' + stage, call = tool ? { id: 'call_' + observations.length, type: 'function', function: { name: tool, arguments: JSON.stringify(args) } } : null, text = call ? null : stage === 'done' ? 'APEX_NATIVE_HOST_SMOKE_PASS' : 'Apex metadata';
            if (body.stream === false) {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ id, object: 'chat.completion', created: 1, model: 'fixture', choices: [{ index: 0, message: { role: 'assistant', content: text, ...(call ? { tool_calls: [call] } : {}) }, finish_reason: call ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 20, total_tokens: 40 } }));
                return;
            }
            res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
            const emit = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta, finish_reason }] }) + '\n\n');
            emit({ role: 'assistant' });
            if (call)
                emit({ tool_calls: [{ index: 0, ...call }] });
            else
                emit({ content: text });
            emit({}, call ? 'tool_calls' : 'stop');
            res.end('data: [DONE]\n\n');
        }
        catch (e) {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: String(e.message ?? e) } }));
        }
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const config = { plugins: [plugin], providers: { fixture: { name: 'Apex local test', package: '@opencode/ai/providers/openai-compatible', settings: { baseURL: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'synthetic-local-only' }, models: { fixture: { name: 'Synthetic', capabilities: { tools: true, input: ['text'], output: ['text'] }, limit: { context: 32768, output: 4096 } } } } }, model: 'fixture/fixture' };
    await writeFile(env.OPENCODE_CONFIG, JSON.stringify(config, null, 2) + '\n');
    const result = await run(cli, ['run', '--standalone', '--auto', '--model', 'fixture/fixture', '--format', 'json', 'Use apex_symbol for apexNativeProbe and apex_context for consumeProbe. Do not use other tools.'], env);
    assert.ok(verifiedSymbol && verifiedContext, `Native tool pipeline did not return both real source results: ${JSON.stringify(observations)}`);
    assert.match(result.stdout, /APEX_NATIVE_HOST_SMOKE_PASS/);
    console.log(JSON.stringify({ ok: true, version, verifiedSymbol, verifiedContext, observations }, null, 2));
}
catch (e) {
    console.error('Native host smoke failed:', String(e.message ?? e).slice(0, 1500));
    console.error(String(e.stderr ?? '').slice(-2000));
    console.error(JSON.stringify({ stage, verifiedSymbol, verifiedContext, observations }));
    process.exitCode = 1;
}
finally {
    if (server) {
        server.closeAllConnections();
        await new Promise(r => server.close(r));
    }
    await rm(temp, { recursive: true, force: true });
}
