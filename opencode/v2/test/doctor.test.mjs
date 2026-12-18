import test from 'node:test';
import assert from 'node:assert/strict';
import { SUPPORTED_HOSTS, isSupportedHost } from '../doctor.mjs';

test('doctor accepts every verified OpenCode host including the current 2.6.3', () => {
    assert.deepEqual(SUPPORTED_HOSTS, ['2.4.6', '2.5.0', '2.5.1', '2.6.3']);
    for (const version of SUPPORTED_HOSTS)
        assert.equal(isSupportedHost(version), true, version);
    assert.equal(isSupportedHost('2.6.4'), false);
    assert.equal(isSupportedHost('2.5.1'), true);
});