import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

async function withTempConfig(fn) {
  const temp = await mkdtemp(path.join(os.tmpdir(), "apex-guard-"));
  const old = process.env.OPENCODE_CONFIG_DIR;
  const previousMode = process.env.APEX_CONTEXT_GUARD_MODE;
  process.env.OPENCODE_CONFIG_DIR = temp;
  delete process.env.APEX_CONTEXT_GUARD_MODE;
  try {
    return await fn(temp);
  } finally {
    if (old === undefined) delete process.env.OPENCODE_CONFIG_DIR;
    else process.env.OPENCODE_CONFIG_DIR = old;
    if (previousMode === undefined) delete process.env.APEX_CONTEXT_GUARD_MODE;
    else process.env.APEX_CONTEXT_GUARD_MODE = previousMode;
    await rm(temp, { recursive: true, force: true });
  }
}

async function readWorkspace(temp) {
  const state = JSON.parse(await readFile(path.join(temp, "apex-context-usage.json"), "utf8"));
  const key = Object.keys(state.workspaces)[0];
  return state.workspaces[key];
}

test("V1 guard warns by default, supports targeted search and explicit strict mode", { timeout: 30000 }, async () => {
  await withTempConfig(async (temp) => {
    const { ApexContextGuard } = await import("../opencode/plugins/apex-context-guard.js");
    const plugin = await ApexContextGuard({ client: { app: { log: async () => {} } } });
    const invoke = async command => plugin["tool.execute.before"]({ tool: "bash" }, { args: { command } });
    await invoke("rg button");
    await invoke("rg button src/index.ts");
    let workspace = await readWorkspace(temp);
    assert.equal(workspace.rawSearchWarned, 1);
    assert.equal(workspace.rawSearchBlocked ?? 0, 0);
    process.env.APEX_CONTEXT_GUARD_MODE = "strict";
    await assert.rejects(invoke("rg findme"), /broad CLI search/);
    await invoke("APEX_CONTEXT_ALLOW_RAW_SEARCH=1 rg findme");
    workspace = await readWorkspace(temp);
    assert.equal(workspace.rawSearchBlocked, 1);
    assert.equal(workspace.rawSearchAllowed, 1);
    await plugin.event({ event: { type: "file.edited", properties: { path: "src/index.ts" } } });
    workspace = await readWorkspace(temp);
    assert.equal(workspace.memoryStale, true);
    await plugin.event({ event: { type: "session.updated" } });
    assert.equal((await readWorkspace(temp)).lastFileEvent, "file.edited");
  });
});

test("V2 guard exports a default definition and uses shell.hook plus event.subscribe", { timeout: 30000 }, async () => {
  await withTempConfig(async (temp) => {
    const { default: guard } = await import("../opencode/plugins/apex-context-guard.js");
    assert.equal(guard.id, "apex.context.guard");
    assert.equal(typeof guard.setup, "function");

    const hooks = {};
    const listeners = [];
    let disposeEvents;
    const events = new ReadableStream({
      start(controller) {
        disposeEvents = () => controller.close();
        listeners.push(controller);
      },
    });
    const ctx = {
      shell: { hook: (name, handler) => { hooks[name] = handler; } },
      event: {
        subscribe: ({ types }) => {
          assert.ok(types.includes("file.edited"));
          return events;
        },
      },
    };

    const dispose = await guard.setup(ctx);
    assert.equal(typeof hooks["create.before"], "function");

    await hooks["create.before"]({ command: "rg button", cwd: temp });
    await hooks["create.before"]({ command: "rg button src/index.ts", cwd: temp });
    let workspace = await readWorkspace(temp);
    assert.equal(workspace.rawSearchWarned, 1);
    assert.equal(workspace.rawSearchBlocked ?? 0, 0);

    process.env.APEX_CONTEXT_GUARD_MODE = "strict";
    await assert.rejects(hooks["create.before"]({ command: "rg findme", cwd: temp }), /broad CLI search/);
    await hooks["create.before"]({ command: "APEX_CONTEXT_ALLOW_RAW_SEARCH=1 rg findme", cwd: temp });
    workspace = await readWorkspace(temp);
    assert.equal(workspace.rawSearchBlocked, 1);
    assert.equal(workspace.rawSearchAllowed, 1);

    // Deliver a file lifecycle event through the subscribed stream.
    listeners[0].enqueue({ type: "file.edited", properties: { path: "src/index.ts" } });
    await new Promise(resolve => setTimeout(resolve, 50));
    workspace = await readWorkspace(temp);
    assert.equal(workspace.memoryStale, true);
    assert.deepEqual(workspace.changedFiles, ["src/index.ts"]);

    disposeEvents();
    await dispose();
  });
});
