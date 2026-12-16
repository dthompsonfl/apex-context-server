import assert from 'node:assert/strict';
import test from 'node:test';
import { APEX_AGENT_GUIDANCE, withApexGuidance } from '../agent-guidance.mjs';

test('agent guidance lists the Apex tools and is appended exactly once', () => {
    for (const tool of ['apex_search', 'apex_symbol', 'apex_trace', 'apex_impact', 'apex_context', 'apex_map', 'apex_outline', 'apex_refactor']) {
        assert.match(APEX_AGENT_GUIDANCE, new RegExp(tool));
    }
    assert.match(APEX_AGENT_GUIDANCE, /writer\/index lock/);
    const system = [{ type: 'text', text: 'base instructions' }];
    assert.equal(withApexGuidance(system), system);
    assert.equal(system.length, 2);
    assert.equal(system[1].text, APEX_AGENT_GUIDANCE);
    withApexGuidance(system);
    assert.equal(system.length, 2);
});

test('agent guidance leaves unexpected values untouched', () => {
    assert.equal(withApexGuidance(undefined), undefined);
    assert.deepEqual(withApexGuidance({ system: [] }), { system: [] });
    const foreign = [{ type: 'text', text: 'keep', metadata: { source: 'another.plugin' } }];
    withApexGuidance(foreign);
    assert.equal(foreign.length, 2);
    assert.equal(foreign[0].text, 'keep');
});
