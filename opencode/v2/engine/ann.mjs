// Deterministic, dependency-free ANN helpers used by the dense index.
// Vectors are projected with a sparse random matrix, clustered with k-means,
// and probed by nearest centroid. Exact rescoring of the candidates happens in
// index.mjs, so this module only decides which vectors deserve a full compare.

export const PROJECTION_DIM = 64;
const SPARSE = 16;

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

const projections = new Map();
export function projectionFor(dimension) {
    const cached = projections.get(dimension);
    if (cached)
        return cached;
    const next = random(0x9e3779b9 ^ dimension), planes = [];
    for (let p = 0; p < PROJECTION_DIM; p++) {
        const entries = [], used = new Set();
        const width = Math.min(SPARSE, dimension);
        while (entries.length < width) {
            const index = Math.floor(next() * dimension);
            if (used.has(index))
                continue;
            used.add(index);
            entries.push([index, next() < 0.5 ? -1 : 1]);
        }
        planes.push(entries);
    }
    projections.set(dimension, planes);
    return planes;
}

/** Project an int8 sketch into the fixed low-dimensional clustering space. */
export function projectSketch(sketch, dimension) {
    const planes = projectionFor(dimension), out = new Float32Array(PROJECTION_DIM);
    for (let p = 0; p < PROJECTION_DIM; p++) {
        let sum = 0;
        for (const [index, sign] of planes[p])
            sum += sketch[index] * sign;
        out[p] = sum;
    }
    return out;
}

export function distanceSquared(a, b) {
    let sum = 0;
    for (let i = 0; i < a.length; i++) {
        const delta = a[i] - b[i];
        sum += delta * delta;
    }
    return sum;
}

/** Farthest-first initialization keeps k-means deterministic across workers. */
export function kmeans(points, k, iterations = 6) {
    if (!points.length)
        return [];
    k = Math.max(1, Math.min(k, points.length));
    const centroids = [Float32Array.from(points[0])];
    const nearest = new Float64Array(points.length).fill(Infinity);
    while (centroids.length < k) {
        const last = centroids.at(-1);
        let best = 0, bestDistance = -1;
        for (let i = 0; i < points.length; i++) {
            nearest[i] = Math.min(nearest[i], distanceSquared(points[i], last));
            if (nearest[i] > bestDistance) {
                bestDistance = nearest[i];
                best = i;
            }
        }
        centroids.push(Float32Array.from(points[best]));
    }
    const assignment = new Int32Array(points.length);
    for (let step = 0; step < iterations; step++) {
        let moved = false;
        for (let i = 0; i < points.length; i++) {
            let best = 0, bestDistance = Infinity;
            for (let c = 0; c < centroids.length; c++) {
                const distance = distanceSquared(points[i], centroids[c]);
                if (distance < bestDistance) {
                    bestDistance = distance;
                    best = c;
                }
            }
            if (assignment[i] !== best) {
                assignment[i] = best;
                moved = true;
            }
        }
        if (!moved && step > 0)
            break;
        const sums = Array.from({ length: centroids.length }, () => new Float64Array(PROJECTION_DIM));
        const counts = new Uint32Array(centroids.length);
        for (let i = 0; i < points.length; i++) {
            const cluster = assignment[i], target = sums[cluster];
            counts[cluster]++;
            for (let d = 0; d < PROJECTION_DIM; d++)
                target[d] += points[i][d];
        }
        for (let c = 0; c < centroids.length; c++) {
            if (!counts[c])
                continue;
            for (let d = 0; d < PROJECTION_DIM; d++)
                centroids[c][d] = sums[c][d] / counts[c];
        }
    }
    return centroids;
}

export function nearestCentroid(point, centroids) {
    let best = 0, bestDistance = Infinity;
    for (let index = 0; index < centroids.length; index++) {
        const distance = distanceSquared(point, centroids[index]);
        if (distance < bestDistance) {
            bestDistance = distance;
            best = index;
        }
    }
    return best;
}

export function nearestCentroids(point, centroids, count) {
    return centroids
        .map((centroid, index) => ({ index, distance: distanceSquared(point, centroid) }))
        .sort((a, b) => a.distance - b.distance || a.index - b.index)
        .slice(0, Math.max(1, Math.min(count, centroids.length)))
        .map(item => item.index);
}

/** Serialize centroids for a SQLite BLOB: uint32 count, then float32 rows. */
export function encodeCentroids(centroids) {
    const header = Buffer.alloc(4), body = Buffer.alloc(centroids.length * PROJECTION_DIM * 4);
    header.writeUInt32LE(centroids.length, 0);
    centroids.forEach((centroid, row) => {
        for (let d = 0; d < PROJECTION_DIM; d++)
            body.writeFloatLE(centroid[d], (row * PROJECTION_DIM + d) * 4);
    });
    return Buffer.concat([header, body]);
}

export function decodeCentroids(blob) {
    if (!blob || blob.length < 4)
        return [];
    const buffer = Buffer.from(blob.buffer ?? blob, blob.byteOffset ?? 0, blob.byteLength ?? blob.length);
    const count = buffer.readUInt32LE(0);
    if (buffer.length !== 4 + count * PROJECTION_DIM * 4)
        throw new Error('Invalid ANN centroid record');
    return Array.from({ length: count }, (_, row) => {
        const centroid = new Float32Array(PROJECTION_DIM);
        for (let d = 0; d < PROJECTION_DIM; d++)
            centroid[d] = buffer.readFloatLE(4 + (row * PROJECTION_DIM + d) * 4);
        return centroid;
    });
}
