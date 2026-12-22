'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { confirmZoneChange, isClearlyOutside } = require('../lib/confirmZones');

function loadDevice()
{
	const filepath = path.join(__dirname, '..', 'drivers', 'user', 'device.js');
	const localRequire = createRequire(filepath);
	const module = { exports: {} };
	vm.runInNewContext(fs.readFileSync(filepath, 'utf8'), {
		module,
		require: (id) => id === 'homey' ? { Device: class {} } : localRequire(id),
		process: { env: {} },
		Date, setTimeout, clearTimeout,
	}, { filename: filepath });
	return module.exports;
}

const HOME = { desc: 'Home', lat: 51.18, lon: 6.92, rad: 200 };

function deviceFor(t, zone)
{
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
	const UserDevice = loadDevice();
	const fired = [];
	const device = new UserDevice();
	device.zone = zone;
	device.getCapabilityValue = () => device.zone;
	device.setCapabilityValue = async (capability, value) =>
	{
		if (capability === 'zone') device.zone = value;
	};
	device._getPresenceZones = () => ['home'];
	device.getName = () => 'Rick';
	device.getData = () => ({ id: 'rick' });
	device.log = () => {};
	device.error = () => {};
	device.zoneSyncGraceUntil = 0;
	device.homey = {
		app: {
			listWaypoints: () => [HOME],
			triggerPersonZoneEvent: async () => {},
		},
		flow: {
			getDeviceTriggerCard: (id) => ({
				async trigger(_device, tokens)
				{
					fired.push({ id, zone: tokens.zone });
				},
			}),
		},
	};
	device._scheduleTimedZoneEvent = async () => {};
	return { device, fired };
}

async function consider(device, location)
{
	const regions = device._regionsFromFix(location);
	const immediateLeave = device._leaveIsClear(location, device._getCurrentZones(), regions);
	await device._considerZoneChange(regions, { immediateLeave });
}

test('a location report stores the phone region list and the new point', async (t) =>
{
	const { device, fired } = deviceFor(t, 'Home');
	const stored = {};
	device.getStoreValue = (key) => stored[key];
	device.setStoreValue = async (key, value) =>
	{
		stored[key] = value;
	};
	device._getLocalTimestamp = async () => 'now';
	device._updateSpeed = async () => {};
	device._recordTrackPoint = async () => {};
	device._refreshMapImage = () => {};
	device._scheduleLocationRequest = () => {};
	device.homey.api = { realtime() {} };
	device.pendingLocation = null;

	await device.updateFromLocation({
		lat: 51.2,
		lon: 6.92,
		accuracy: 10,
		velocity: 30,
		regions: [],
		timestamp: Date.now(),
	});

	assert.equal(stored.lastLocation.lat, 51.2);
	assert.equal(stored.lastLocation.lon, 6.92);
	assert.deepEqual(stored.lastLocation.regions, []);
	assert.deepEqual(fired, [{ id: 'left_zone', zone: 'Home' }]);
});

test('a leave beside the circle waits for three reports, a far fix leaves at once', () =>
{
	assert.equal(isClearlyOutside(250, 200), false);
	assert.equal(isClearlyOutside(401, 200), true);

	const first = confirmZoneChange(['Home'], [], null);
	assert.equal(first.shouldApply, false);
	assert.equal(first.pendingChange.confirmationCount, 1);
	const second = confirmZoneChange(['Home'], [], first.pendingChange);
	assert.equal(second.shouldApply, false);
	const third = confirmZoneChange(['Home'], [], second.pendingChange);
	assert.equal(third.shouldApply, true);

	const far = confirmZoneChange(['Home'], [], null, { immediate: true });
	assert.equal(far.shouldApply, true);
	assert.equal(far.pendingChange, null);
});

test('a fix far outside drops a stale phone region and leaves on the first report', async (t) =>
{
	const { device, fired } = deviceFor(t, 'Home');
	await consider(device, { lat: 51.20, lon: 6.92, regions: ['Home'] });
	assert.equal(device.zone, 'Unknown');
	assert.deepEqual(fired, [{ id: 'left_zone', zone: 'Home' }]);
});

test('a fix just outside the circle keeps the zone until the third report', async (t) =>
{
	const { device, fired } = deviceFor(t, 'Home');
	const near = { lat: 51.182, lon: 6.92, regions: [] };
	await consider(device, near);
	await consider(device, near);
	assert.equal(device.zone, 'Home');
	assert.deepEqual(fired, []);
	await consider(device, near);
	assert.equal(device.zone, 'Unknown');
	assert.deepEqual(fired, [{ id: 'left_zone', zone: 'Home' }]);
});

test('startup grace writes the zone quietly and emits the net change once when the window ends', async (t) =>
{
	const { device, fired } = deviceFor(t, 'Home');
	device.zoneSyncGraceUntil = 5000;
	await consider(device, { lat: 51.20, lon: 6.92, regions: [] });
	assert.equal(device.zone, 'Unknown');
	assert.deepEqual(fired, []);
	t.mock.timers.tick(5000);
	await Promise.resolve();
	await Promise.resolve();
	assert.deepEqual(fired, [{ id: 'left_zone', zone: 'Home' }]);
});

test('a round trip inside the startup window emits nothing when the name ends unchanged', async (t) =>
{
	const { device, fired } = deviceFor(t, 'Home');
	device.zoneSyncGraceUntil = 5000;
	await consider(device, { lat: 51.20, lon: 6.92, regions: [] });
	await consider(device, { lat: 51.18, lon: 6.92, regions: [] });
	assert.equal(device.zone, 'Home');
	t.mock.timers.tick(5000);
	await Promise.resolve();
	await Promise.resolve();
	assert.deepEqual(fired, []);
});
