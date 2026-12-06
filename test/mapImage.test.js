'use strict';

const assert = require('node:assert/strict');
const {
	test, beforeEach, afterEach, after, mock,
} = require('node:test');
const workerThreads = require('node:worker_threads');
const fs = require('node:fs').promises;
const os = require('node:os');
const path = require('node:path');
const { PNG } = require('pngjs');

const activeWorkers = new Set();
let peakWorkers = 0;
let terminateNextWorker = false;
const OriginalWorker = workerThreads.Worker;
mock.method(workerThreads, 'Worker', class extends OriginalWorker
{
	constructor(...args)
	{
		super(...args);
		activeWorkers.add(this);
		peakWorkers = Math.max(peakWorkers, activeWorkers.size);
		this.once('exit', () => activeWorkers.delete(this));
		if (terminateNextWorker)
		{
			terminateNextWorker = false;
			this.once('online', () => this.terminate());
		}
	}
});

const map = require('../lib/mapImage');
const tile = new PNG({ width: 256, height: 256 });
for (let offset = 0; offset < tile.data.length; offset += 4)
{
	tile.data.set([90, 130, 170, 255], offset);
}
const tileBuffer = PNG.sync.write(tile);
let fetchCount = 0;
let fetchError = null;
let userdataPath;
mock.method(global, 'fetch', async () =>
{
	fetchCount++;
	if (fetchError) throw fetchError;
	return {
		ok: true,
		status: 200,
		headers: new Map(),
		arrayBuffer: async () => tileBuffer,
	};
});

beforeEach(async () =>
{
	userdataPath = await fs.mkdtemp(path.join(os.tmpdir(), 'zonetracks-map-test-'));
	const settings = new Map();
	await map.initializeTileCache({
		get: (key) => settings.get(key),
		set: (key, value) => settings.set(key, value),
		unset: (key) => settings.delete(key),
	}, userdataPath);
	peakWorkers = 0;
	fetchCount = 0;
	fetchError = null;
});

afterEach(async () =>
{
	map.clearTileMemoryCache();
	await fs.rm(userdataPath, { recursive: true, force: true });
	assert.equal(activeWorkers.size, 0, 'render promises must wait for worker exit');
	assert.equal(map.getRenderStats().active, 0);
	assert.equal(map.getRenderStats().queued, 0);
});

after(() => mock.restoreAll());

test('live maps and journeys share cached tiles without detaching their buffers', async () =>
{
	const location = { lat: 52, lon: 0 };
	const first = PNG.sync.read(await map.renderUserMapImage({ location, track: [], zone: 'Home' }));
	assert.ok(fetchCount > 0);
	assert.equal(first.width, 480);
	assert.equal(first.height, 480);
	assert.deepEqual([...first.data.subarray(0, 4)], [90, 130, 170, 255]);

	const journey = {
		start: 1000,
		end: 2000,
		points: [
			{ lat: 52, lon: -0.0045, timestamp: 1000 },
			{ lat: 52, lon: 0.0045, timestamp: 2000 },
		],
	};
	const second = PNG.sync.read(await map.renderJourneyMapImage({ journey }));
	const afterJourney = fetchCount;
	assert.deepEqual([...second.data.subarray(0, 4)], [90, 130, 170, 255]);
	const hitsBeforeRepeat = map.getTileStats().cacheHits;
	const repeated = PNG.sync.read(await map.renderUserMapImage({ location, track: [], zone: 'Home' }));
	assert.equal(fetchCount, afterJourney);
	assert.deepEqual([...repeated.data.subarray(0, 4)], [90, 130, 170, 255]);
	assert.ok(map.getTileStats().cacheHits > hitsBeforeRepeat);
	assert.ok(map.getTileStats().memoryCacheBytes > 0);
	assert.ok(map.getTileStats().diskCacheBytes > 0);
	assert.equal(map.getTileStats().storedBase64Bytes, 0);
	assert.ok(map.getRenderStats().lastWorkerHeap.used_heap_size > 0);
});

test('placeholder images retain dimensions and require no tile requests', async () =>
{
	for (const buffer of await Promise.all([
		map.renderUserMapImage({ width: 240, height: 200, track: [] }),
		map.renderJourneyMapImage({ width: 240, height: 200 }),
	]))
	{
		assert.ok(Buffer.isBuffer(buffer));
		const image = PNG.sync.read(buffer);
		assert.equal(image.width, 240);
		assert.equal(image.height, 200);
		assert.deepEqual([...image.data.subarray(0, 4)], [232, 228, 220, 255]);
	}
	assert.equal(fetchCount, 0);
	assert.equal(peakWorkers, 1, 'concurrent requests must not create concurrent rendering heaps');
});

test('tile failures are reported to the caller while still producing a map', async () =>
{
	fetchError = new Error('Tile service unavailable');
	const errors = [];
	const buffer = await map.renderUserMapImage({
		location: { lat: 52, lon: 0 },
		onError: (err) => errors.push(err),
	});
	assert.equal(PNG.sync.read(buffer).width, 480);
	assert.ok(errors.length > 0);
	assert.ok(errors.every((err) => err instanceof Error && err.message === fetchError.message));
});

test('render failures reject and do not prevent the next queued render', async () =>
{
	const [failed, recovered] = await Promise.allSettled([
		map.renderUserMapImage({ width: -1, height: 200 }),
		map.renderJourneyMapImage({ width: 240, height: 200 }),
	]);
	assert.equal(failed.status, 'rejected');
	assert.ok(failed.reason instanceof Error);
	assert.equal(recovered.status, 'fulfilled');
	assert.equal(PNG.sync.read(recovered.value).height, 200);
	assert.equal(peakWorkers, 1);
});

test('an unexpected worker exit rejects instead of leaving the render queue blocked', async () =>
{
	terminateNextWorker = true;
	await assert.rejects(map.renderUserMapImage({}), /Map renderer exited without an image/);
	assert.equal(PNG.sync.read(await map.renderUserMapImage({})).width, 480);
});

test('a throwing tile-error handler rejects and tears down its worker', async () =>
{
	fetchError = new Error('Tile service unavailable');
	await assert.rejects(map.renderUserMapImage({
		location: { lat: 52, lon: 0 },
		onError: () => { throw new Error('Error handler failed'); },
	}), /Error handler failed/);
});

test('persisted cache reads and diagnostics do not clone the full Homey setting per tile', async () =>
{
	const entries = [
		{ key: '16/32768/32768', buffer: tileBuffer.toString('base64'), expires: Date.now() + 60000 },
		{ key: '16/32769/32768', buffer: tileBuffer.toString('base64'), expires: Date.now() + 60000 },
	];
	const settings = new Map([['mapTileCache', entries]]);
	let legacyReads = 0;
	const writes = [];
	await map.initializeTileCache({
		get: (key) =>
		{
			if (key === 'mapTileCache') legacyReads++;
			const value = settings.get(key);
			return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
		},
		set: (key, value) =>
		{
			writes.push(key);
			settings.set(key, value);
		},
		unset: (key) => settings.delete(key),
	}, userdataPath);

	for (const x of [32768, 32769, 32768])
	{
		map.clearTileMemoryCache();
		assert.deepEqual(await map.fetchTileBuffer(16, x, 32768), tileBuffer);
		assert.equal(map.getTileStats().cacheSize, 2);
	}
	assert.equal(fetchCount, 0);
	assert.equal(legacyReads, 1, 'Homey should clone its legacy cache only at initialization');

	await map.fetchTileBuffer(16, 32770, 32768);
	assert.equal(map.getTileStats().cacheSize, 3);
	assert.equal(legacyReads, 1, 'persisting a new tile must not reread the entire setting');
	assert.deepEqual(writes, ['mapTileCacheDirectory'], 'tile lookups and writes must not update Homey settings');
	await map.clearTileCache();
	assert.equal(map.getTileStats().cacheSize, 0);
	assert.equal(map.getTileStats().storedBase64Bytes, 0);
});

test('expired disk entries retain conditional revalidation after migration', async (t) =>
{
	const settings = new Map([['mapTileCache', [{
		key: '16/0/0',
		buffer: tileBuffer.toString('base64'),
		expires: 0,
		etag: '"cached"',
		lastModified: 'Mon, 30 Nov 2026 12:00:00 GMT',
	}]]]);
	const storage = {
		get: (key) => settings.get(key),
		set: (key, value) => settings.set(key, value),
		unset: (key) => settings.delete(key),
	};
	await map.initializeTileCache(storage, userdataPath);
	let revalidations = 0;
	t.mock.method(global, 'fetch', async (_url, { headers }) =>
	{
		revalidations++;
		assert.equal(headers['If-None-Match'], '"cached"');
		assert.equal(headers['If-Modified-Since'], 'Mon, 30 Nov 2026 12:00:00 GMT');
		return { status: 304 };
	});

	assert.deepEqual(await map.fetchTileBuffer(16, 0, 0), tileBuffer);
	const directory = path.join(userdataPath, `map-tiles-${settings.get('mapTileCacheDirectory')}`);
	const index = JSON.parse(await fs.readFile(path.join(directory, 'index.json'), 'utf8'));
	assert.ok(index[0].expires > Date.now() + (6 * 24 * 60 * 60 * 1000));
	await map.initializeTileCache(storage, userdataPath);
	assert.deepEqual(await map.fetchTileBuffer(16, 0, 0), tileBuffer);
	assert.equal(revalidations, 1);
});

test('recent journeys scan backward without copying every stored point', () =>
{
	const oldJourney = Array.from({ length: 500 }, (_, index) => ({
		lat: 52,
		lon: index / 10000,
		timestamp: 1000 + (index * 1000),
	}));
	const newestJourney = [
		{ lat: 53, lon: 0, timestamp: 700000 },
		{ lat: 53, lon: 0.001, timestamp: 701000 },
	];
	const journeys = map.buildRecentJourneys([...oldJourney, ...newestJourney], 30000, 2);

	assert.equal(journeys.length, 2);
	assert.deepEqual(journeys[0].points, newestJourney);
	assert.equal(journeys[1].start, oldJourney[0].timestamp);
	assert.equal(journeys[1].end, oldJourney.at(-1).timestamp);
	assert.equal(journeys[1].points.length, 400);
	assert.deepEqual(journeys[1].points[0], oldJourney[100]);
	assert.deepEqual(journeys[1].points.at(-1), oldJourney.at(-1));
});

test('concurrent requests for the same tile share one upstream response', async (t) =>
{
	let releases;
	const gate = new Promise((resolve) => { releases = resolve; });
	let requests = 0;
	t.mock.method(global, 'fetch', async () =>
	{
		requests++;
		await gate;
		return {
			ok: true,
			status: 200,
			headers: new Map(),
			arrayBuffer: async () => tileBuffer,
		};
	});

	const first = map.fetchTileBuffer(16, 123, 456);
	const second = map.fetchTileBuffer(16, 123, 456);
	await Promise.resolve();
	releases();
	const buffers = await Promise.all([first, second]);
	assert.deepEqual(buffers, [tileBuffer, tileBuffer]);
	assert.equal(requests, 1);
	assert.ok(map.getTileStats().coalesced > 0);
});
