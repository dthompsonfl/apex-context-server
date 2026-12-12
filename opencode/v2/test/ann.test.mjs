import test from 'node:test';
import assert from 'node:assert/strict';
import {
    decodeCentroids,
    encodeCentroids,
    kmeans,
    nearestCentroids,
    projectSketch,
    projectionFor,
} from '../engine/ann.mjs';

function random(seed) {
    let state = seed >>> 0;
    return () => {
        state ^= state << 13;
        state >>>= 0;
        state ^= state >> 17;
        state ^= state << 5;
        state >>>= 0;
        return state / 4294967296;
    };
}

function sketch(dimension, center, noise) {
    const next = random(noise), out = new Int8Array(dimension);
    for (let i = 0; i < dimension; i++)
        out[i] = Math.max(-127, Math.min(127, Math.round(center[i % center.length] + (next() - 0.5) * 20)));
    return out;
}

test('projection is deterministic, dimension-scoped and round-trips centroids', () => {
    assert.equal(projectionFor(32), projectionFor(32));
    const a = projectSketch(new Int8Array(32).fill(3), 32);
    const b = projectSketch(new Int8Array(32).fill(3), 32);
    assert.deepEqual([...a], [...b]);
    const centroids = [Float32Array.from(a), Float32Array.from(b)];
    const decoded = decodeCentroids(encodeCentroids(centroids));
    assert.equal(decoded.length, 2);
    assert.deepEqual([...decoded[0]], [...a]);
    assert.throws(() => decodeCentroids(Buffer.from([1, 0, 0, 0])), /Invalid ANN/);
});

test('IVF probing keeps high recall on clustered sketches', () => {
    const dimension = 128, clusters = 8, perCluster = 60, next = random(7);
    const centers = Array.from({ length: clusters }, () => Array.from({ length: dimension }, () => (next() - 0.5) * 200));
    const points = [], originals = [];
    for (let c = 0; c < clusters; c++) {
        for (let i = 0; i < perCluster; i++) {
            const raw = sketch(dimension, centers[c], c * 1000 + i);
            originals.push(raw);
            points.push(projectSketch(raw, dimension));
        }
    }
    const centroids = kmeans(points, clusters, 8);
    let hits = 0, total = 0;
    for (let q = 0; q < 40; q++) {
        const query = points[(q * 37) % points.length];
        const exact = points
            .map((point, index) => ({ index, score: point.reduce((sum, value, d) => sum + value * query[d], 0) }))
            .sort((a, b) => b.score - a.score)
            .slice(0, 5)
            .map(item => item.index);
        const probe = nearestCentroids(query, centroids, 2);
        const candidates = new Set();
        points.forEach((point, index) => {
            const nearest = nearestCentroids(point, centroids, 1)[0];
            if (probe.includes(nearest))
                candidates.add(index);
        });
        for (const expected of exact) {
            total++;
            if (candidates.has(expected))
                hits++;
        }
        assert.ok(originals.length > 0);
    }
    assert.ok(hits / total >= 0.8, `recall ${hits}/${total}`);
});
