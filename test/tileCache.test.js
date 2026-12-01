'use strict';

const assert = require('node:assert/strict');
const { test, beforeEach, afterEach } = require('node:test');
const fs = require('node:fs').promises;
const os = require('node:os');
const path = require('node:path');
const TileCache = require('../lib/tileCache');

let userdataPath;
let settings;
let storage;
let settingWrites;

beforeEach(async () =>
{
	userdataPath = await fs.mkdtemp(path.join(os.tmpdir(), 'zonetracks-cache-test-'));
	settings = new Map();
	settingWrites = [];
	storage = {
		get: (key) => settings.get(key),
		set: (key, value) =>
		{
			settingWrites.push({ key, bytes: Buffer.byteLength(JSON.stringify(value)) });
			settings.set(key, value);
		},
		unset: (key) => settings.delete(key),
	};
});

afterEach(async () => fs.rm(userdataPath, { recursive: true, force: true }));

test('a full legacy cache migrates to disk and survives restart and eviction without settings writes', async () =>
{
	const entries = Array.from({ length: 256 }, (_, x) => ({
		key: `16/${x}/0`,
		buffer: Buffer.alloc(24 * 1024, x).toString('base64'),
		expires: Date.now() + 60000,
		etag: `"tile-${x}"`,
	}));
	settings.set('mapTileCache', entries);
	let cache = new TileCache(storage, userdataPath);
	await cache.initialize();
	assert.equal(settings.has('mapTileCache'), false);
	assert.equal(cache.getStats().cacheSize, 256);
	assert.ok(settingWrites.every((write) => write.bytes < 100));
	assert.equal(settingWrites.length, 1, 'only the random cache directory identifier belongs in settings');

	cache = new TileCache(storage, userdataPath);
	await cache.initialize();
	const saved = await cache.read('16/1/0');
	assert.deepEqual(saved.buffer, Buffer.alloc(24 * 1024, 1));
	assert.equal(saved.etag, '"tile-1"');
	assert.equal(saved.expires, entries[1].expires);

	settingWrites.length = 0;
	await cache.write('16/256/0', { buffer: Buffer.from('new tile'), expires: Date.now() + 60000 });
	assert.equal(cache.getStats().cacheSize, 256);
	assert.equal(await cache.read('16/0/0'), null);
	assert.equal((await cache.read('16/256/0')).buffer.toString(), 'new tile');
	assert.equal((await fs.readdir(cache.directory)).length, 257, 'evicted tile files must be removed');
	assert.deepEqual(settingWrites, [], 'new tiles and their index must bypass Homey settings entirely');
});

test('interrupted migration retains the legacy cache and resumes from its committed disk index', async (t) =>
{
	const entries = [0, 1].map((x) => ({
		key: `16/${x}/0`, buffer: Buffer.from(`tile-${x}`).toString('base64'), expires: Date.now() + 60000,
	}));
	settings.set('mapTileCache', entries);
	const rename = fs.rename;
	let commits = 0;
	t.mock.method(fs, 'rename', async (...args) =>
	{
		if (++commits === 2) throw new Error('Index write failed');
		return rename(...args);
	});
	await assert.rejects(new TileCache(storage, userdataPath).initialize(), /Index write failed/);
	assert.deepEqual(settings.get('mapTileCache'), entries);

	t.mock.restoreAll();
	const resumed = new TileCache(storage, userdataPath);
	await resumed.initialize();
	assert.equal(settings.has('mapTileCache'), false);
	assert.equal((await resumed.read('16/0/0')).buffer.toString(), 'tile-0');
	assert.equal((await resumed.read('16/1/0')).buffer.toString(), 'tile-1');
	assert.equal((await fs.readdir(resumed.directory)).length, 3);
});

test('concurrent writes are serialized and clearing removes tile files without updating settings', async () =>
{
	const cache = new TileCache(storage, userdataPath);
	await cache.initialize();
	settingWrites.length = 0;
	await Promise.all([0, 1, 2].map((x) => cache.write(`16/${x}/0`, {
		buffer: Buffer.from(`tile-${x}`), expires: Date.now() + 60000,
	})));
	const reopened = new TileCache(storage, userdataPath);
	await reopened.initialize();
	assert.equal(reopened.getStats().cacheSize, 3);
	assert.equal(await reopened.clear(), 3);
	assert.deepEqual(await fs.readdir(reopened.directory), ['index.json']);
	assert.equal(await reopened.read('16/0/0'), null);
	assert.deepEqual(settingWrites, []);
});

test('cache paths reject traversal and never delete unrelated userdata files', async () =>
{
	const outside = path.join(userdataPath, 'outside.png');
	await fs.writeFile(outside, 'untouched');
	settings.set('mapTileCacheDirectory', '..');
	await assert.rejects(new TileCache(storage, userdataPath).initialize(), /Invalid map tile cache directory/);

	settings.delete('mapTileCacheDirectory');
	const cache = new TileCache(storage, userdataPath);
	await cache.initialize();
	await fs.writeFile(path.join(cache.directory, 'index.json'), JSON.stringify([{
		key: '16/0/0', file: '..\\outside.png', expires: 0, bytes: 9,
	}]));
	await assert.rejects(new TileCache(storage, userdataPath).initialize(), /Invalid map tile cache index/);
	assert.equal(await fs.readFile(outside, 'utf8'), 'untouched');
});
