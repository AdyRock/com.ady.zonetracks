'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

function loadAppClass()
{
	const filepath = path.join(__dirname, '..', 'app.js');
	const localRequire = createRequire(filepath);
	const module = { exports: {} };
	vm.runInNewContext(fs.readFileSync(filepath, 'utf8'), {
		module,
		require: (id) => id === 'homey' ? { App: class {} } : localRequire(id),
		process: { env: {} },
		Buffer,
		Date,
		setTimeout,
		clearTimeout,
	}, { filename: filepath });
	return module.exports;
}

test('HTTP connector creation does not load the MQTT dependency', () =>
{
	const script = `
		const { createConnector } = require('./lib/connectors');
		const homey = { settings: { get: (key) => key === 'connectionMethod' ? 'http' : null } };
		createConnector(homey);
		process.stdout.write(String(Boolean(require.cache[require.resolve('mqtt')])));
	`;
	const result = spawnSync(process.execPath, ['-e', script], {
		cwd: path.join(__dirname, '..'),
		encoding: 'utf8',
	});
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.stdout, 'false');
});

test('incoming location state is bounded and completed queues are released', async () =>
{
	const App = loadAppClass();
	const app = new App();
	app.locationUpdateQueues = new Map();
	app.processedLocationIds = new Map();
	app._log = () => {};
	app._logError = () => {};
	let release;
	const gate = new Promise((resolve) => { release = resolve; });
	app._updateUserDevice = () => gate;

	const updates = Array.from({ length: 300 }, (_, index) =>
		app._onLocation({
			user: `user-${index}`,
			device: 'device',
			lat: 52,
			lon: 0,
			timestamp: index + 1,
			messageId: String(index),
		}));
	assert.equal(app.locationUpdateQueues.size, 256);
	release();
	await Promise.all(updates);

	assert.equal(app.locationUpdateQueues.size, 0);
	assert.equal(app.processedLocationIds.size, 256);
	assert.equal(app.lastLocations, undefined);
});

test('unpaired MQTT reports are discarded before allocating location state', async () =>
{
	const App = loadAppClass();
	const app = new App();
	app.locationUpdateQueues = new Map();
	app.processedLocationIds = new Map();
	app.homey = { drivers: { getDriver: () => ({ getDevices: () => [] }) } };
	app._updateUserDevice = async () => { throw new Error('Unpaired report must not be updated'); };

	await app._onLocation({ user: 'other', device: 'phone', timestamp: 1 });

	assert.equal(app.locationUpdateQueues.size, 0);
	assert.equal(app.processedLocationIds.size, 0);
});

test('waypoint sync reuses a small revision signature', () =>
{
	const App = loadAppClass();
	const app = new App();
	const waypoint = {
		id: 'zone-1',
		desc: 'Home',
		lat: 52,
		lon: 0,
		toJSON()
		{
			throw new Error('Waypoints should not be stringified for deduplication');
		},
	};
	let syncs = 0;
	app.waypointRevision = 3;
	app.mqttWaypointSyncSignatures = new Map();
	app.connector = { syncWaypoints: () => { syncs++; return true; } };
	app.listWaypoints = () => [waypoint];
	app._setWaypointsDelivered = () => {};
	app._log = () => {};
	const device = {
		getData: () => ({ id: 'device-1' }),
		getStoreValue: (key) => key === 'lastTopic' ? 'owntracks/user/device' : null,
		getName: () => 'User',
	};

	assert.equal(app._syncMqttWaypointsToDevice(device), true);
	assert.equal(app._syncMqttWaypointsToDevice(device), false);
	assert.equal(syncs, 1);
	assert.equal(app.mqttWaypointSyncSignatures.get('device-1'), 'owntracks/user/device:3');
});

test('unchanged MQTT avatar cards are published only once', async () =>
{
	const App = loadAppClass();
	const app = new App();
	const published = [];
	app.connector = { publish: (topic, card) => published.push({ topic, card }) };
	app.mqttCardVersions = new Map();
	app.mqttPublishedCardSignatures = new Map();
	app._log = () => {};
	const device = {
		getData: () => ({ id: 'device-1' }),
		getName: () => 'User',
		getUserId: () => 'user',
		getStoreValue: (key) =>
		{
			if (key === 'lastTopic') return 'owntracks/user/device';
			if (key === 'lastTrackerId') return 'AB';
			return null;
		},
		getAvatarBase64: async () => 'aGVsbG8=',
	};

	await app._publishMqttCard(device);
	await app._publishMqttCard(device);
	assert.equal(published.length, 1);
	app._invalidateMqttCard(device);
	await app._publishMqttCard(device);
	assert.equal(published.length, 2);
});

test('widget payload does not materialize full tracks for every user', () =>
{
	const App = loadAppClass();
	const app = new App();
	const track = Array.from({ length: 1000 }, (_, index) => ({
		lat: 52,
		lon: index / 10000,
		timestamp: 1000 + (index * 1000),
	}));
	const device = {
		__id: 'homey-device-1',
		getData: () => ({ id: 'device-1' }),
		getName: () => 'User',
		getCapabilityValue: () => null,
		getStoreValue: () => null,
		getTrackHistory: () => track,
	};
	app.homey = {
		drivers: { getDriver: () => ({ getDevices: () => [device] }) },
		settings: { get: () => null },
	};
	app.listTracks = () => { throw new Error('Full track payload should not be built'); };
	app.getDefaultMapLocation = () => null;
	app.listMapWaypoints = () => [];
	app._getWidgetHiddenUsers = () => ({});
	app._getWidgetTracksVisible = () => ({});

	const result = app.getWidgetMapData('widget-1');
	assert.equal(result.users.length, 1);
	assert.equal(result.users[0].journeys.length, 1);
	assert.equal(result.users[0].journeys[0].points.length, 80);
	assert.equal(result.users[0].track, undefined);
});
