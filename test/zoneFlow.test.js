'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

function loadHomeyClass(filename)
{
	const filepath = filename === 'app.js'
		? path.join(__dirname, '..', filename)
		: path.join(__dirname, '..', 'drivers', 'user', filename);
	const localRequire = createRequire(filepath);
	const module = { exports: {} };
	vm.runInNewContext(fs.readFileSync(filepath, 'utf8'), {
		module,
		require: (id) => id === 'homey' ? { Device: class {}, Driver: class {}, App: class {} } : localRequire(id),
		process: { env: {} },
		Date, setTimeout, clearTimeout,
	}, { filename: filepath });
	return module.exports;
}

async function setup(t, values)
{
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
	const UserDevice = loadHomeyClass('device.js');
	const UserDriver = loadHomeyClass('driver.js');
	const App = loadHomeyClass('app.js');
	const fired = [];
	const errors = [];
	const cards = new Map();
	const getCard = (id) =>
	{
		if (!cards.has(id))
		{
			cards.set(id, {
				registerArgumentAutocompleteListener() {},
				registerRunListener(listener) { this.listener = listener; },
				async getArgumentValues() { return values[id] || []; },
				async trigger(...triggerArgs)
				{
					const [tokens, state] = id.startsWith('person_') ? triggerArgs : triggerArgs.slice(1);
					const configured = values[id] || [];
					const matches = this.listener && configured.length
						? await Promise.all(configured.map((args) => this.listener(args, state)))
						: [true];
					if (matches.some(Boolean)) fired.push({ id, user: tokens.user, zone: tokens.zone, durationMs: state && state.durationMs });
				},
			});
		}
		return cards.get(id);
	};
	const homey = {
		flow: { getDeviceTriggerCard: getCard, getConditionCard: getCard, getTriggerCard: getCard },
	};
	homey.app = new App();
	homey.app.homey = homey;
	homey.app.listWaypoints = () => [];
	homey.app.personEnteredZoneCard = getCard('person_entered_zone');
	homey.app.personLeftZoneCard = getCard('person_left_zone');
	homey.app._registerTimedPersonZoneCards();
	const driver = new UserDriver();
	driver.homey = homey;
	await driver.onInit();
	const createDevice = (name = 'Test') =>
	{
		const device = new UserDevice();
		device.homey = homey;
		device.zone = 'Unknown';
		device.getCapabilityValue = () => device.zone;
		device.setCapabilityValue = async (capability, value) =>
		{
			if (capability === 'zone') device.zone = value;
		};
		device._getPresenceZones = () => ['home'];
		device.getName = () => name;
		device.log = () => {};
		device.error = (...args) => errors.push(args);
		device.zoneSyncGraceUntil = 0;
		t.after(() => device._clearTimedZoneEvents());
		return device;
	};
	return { device: createDevice(), createDevice, fired, errors, cards };
}

async function flush()
{
	for (let index = 0; index < 8; index++) await Promise.resolve();
}

const duration = (zone, amount, unit = 'seconds') => ({ zone: { id: zone, name: zone }, duration: amount, unit });

test('immediate zone cards run only for the selected zone', async (t) =>
{
	const { device, fired } = await setup(t, {
		entered_zone: [{ zone: { id: 'Home', name: 'Home' } }],
		left_zone: [{ zone: { id: 'Home', name: 'Home' } }],
	});
	await device._applyZones(['Home']);
	await device._applyZones(['Work']);
	assert.deepEqual(
		fired.filter((event) => event.id === 'entered_zone' || event.id === 'left_zone').map((event) => [event.id, event.zone]),
		[['entered_zone', 'Home'], ['left_zone', 'Home']],
	);
});

test('timed entries honor seconds/minutes, deduplicate durations, and leave immediate cards unchanged', async (t) =>
{
	const { device, fired, errors } = await setup(t, {
		entered_zone_for: [duration('Home', 2), duration('HOME', 2), duration('Home', 1, 'minutes'), duration('Work', 1)],
	});
	await device._applyZones(['Home']);
	assert.equal(fired.filter((event) => event.id === 'entered_zone').length, 1);
	t.mock.timers.tick(1999);
	await flush();
	assert.equal(fired.filter((event) => event.id === 'entered_zone_for').length, 0);
	t.mock.timers.tick(1);
	await flush();
	assert.equal(fired.filter((event) => event.id === 'entered_zone_for').length, 1);
	t.mock.timers.tick(57999);
	await flush();
	assert.equal(fired.filter((event) => event.id === 'entered_zone_for').length, 1);
	t.mock.timers.tick(1);
	await flush();
	assert.deepEqual(fired.filter((event) => event.id === 'entered_zone_for').map((event) => event.durationMs), [2000, 60000]);
	t.mock.timers.tick(60000);
	await flush();
	assert.equal(fired.filter((event) => event.id === 'entered_zone_for').length, 2);
	assert.equal(device.timedZoneEvents.size, 0);
	assert.deepEqual(errors, []);
});

test('crossing back cancels both entry and exit timers while overlapping zones remain independent', async (t) =>
{
	const { device, fired } = await setup(t, {
		entered_zone_for: [duration('Home', 5), duration('Work', 5)],
		left_zone_for: [duration('Home', 5), duration('Work', 5)],
	});
	await device._applyZones(['Home', 'Work']);
	t.mock.timers.tick(2000);
	await device._applyZones(['Work']);
	t.mock.timers.tick(3000);
	await flush();
	assert.deepEqual(fired.filter((event) => event.id.endsWith('_for')).map((event) => [event.id, event.zone]),
		[['entered_zone_for', 'Work']]);
	await device._applyZones(['Home']);
	t.mock.timers.tick(5000);
	await flush();
	assert.deepEqual(fired.filter((event) => event.id.endsWith('_for')).map((event) => [event.id, event.zone]),
		[['entered_zone_for', 'Work'], ['entered_zone_for', 'Home'], ['left_zone_for', 'Work']]);
});

test('startup resync, uninitialization, and deletion clear pending timers without replay', async (t) =>
{
	const { device, fired } = await setup(t, {
		entered_zone_for: [duration('Home', 1)],
		person_entered_zone_for: [{ duration: 1, unit: 'seconds' }],
	});
	await device._applyZones(['Home']);
	device.zoneSyncGraceUntil = Date.now() + 10000;
	await device._considerZoneChange(['Home']);
	t.mock.timers.tick(1000);
	await flush();
	assert.equal(fired.filter((event) => event.id.endsWith('_for')).length, 0);
	await device._applyZones([]);
	await device._applyZones(['Home']);
	await device.onUninit();
	t.mock.timers.tick(1000);
	await flush();
	await device._applyZones([]);
	await device._applyZones(['Home']);
	await device.onDeleted();
	t.mock.timers.tick(1000);
	await flush();
	assert.equal(fired.filter((event) => event.id.endsWith('_for')).length, 0);
	assert.equal(device.timedZoneEvents.size, 0);
});

test('a transition during argument lookup cannot resurrect a cancelled timer', async (t) =>
{
	const { device, cards, fired } = await setup(t, { entered_zone_for: [duration('Home', 1)] });
	let resolve;
	let resolvePerson;
	cards.get('entered_zone_for').getArgumentValues = () => new Promise((done) => { resolve = done; });
	cards.get('person_entered_zone_for').getArgumentValues = () => new Promise((done) => { resolvePerson = done; });
	await device._applyZones(['Home']);
	await device._applyZones([]);
	resolve([duration('Home', 1)]);
	resolvePerson([{ duration: 1, unit: 'seconds' }]);
	await flush();
	t.mock.timers.tick(1000);
	await flush();
	assert.equal(fired.filter((event) => event.id.endsWith('_for')).length, 0);
});

test('long durations do not overflow Node timers, and invalid configuration is reported', async (t) =>
{
	const milliseconds = 36000 * 60000;
	const { device, fired, errors } = await setup(t, { entered_zone_for: [duration('Home', 36000, 'minutes')] });
	await device._applyZones(['Home']);
	t.mock.timers.tick(2147483647);
	await flush();
	assert.equal(fired.filter((event) => event.id.endsWith('_for')).length, 0);
	t.mock.timers.tick(milliseconds - 2147483647);
	await flush();
	assert.equal(fired.filter((event) => event.id.endsWith('_for')).length, 1);
	device.homey.flow.getDeviceTriggerCard('entered_zone_for').getArgumentValues = async () => [duration('Home', 0)];
	await device._applyZones([]);
	await device._applyZones(['Home']);
	await flush();
	assert.equal(errors.length, 1);
	assert.match(String(errors[0][1]), /positive duration/);
});

test('exit timing starts only after confirmation, and repeated unchanged reports do not reset it', async (t) =>
{
	const { device, fired } = await setup(t, { left_zone_for: [duration('Home', 5)] });
	await device._considerZoneChange(['Home']);
	await device._considerZoneChange([]);
	t.mock.timers.tick(2000);
	await device._considerZoneChange([]);
	t.mock.timers.tick(2000);
	await device._considerZoneChange([]);
	t.mock.timers.tick(4000);
	await device._considerZoneChange([]);
	await flush();
	assert.equal(fired.filter((event) => event.id === 'left_zone_for').length, 0);
	t.mock.timers.tick(1000);
	await flush();
	assert.equal(fired.filter((event) => event.id === 'left_zone_for').length, 1);
});

test('app-level entry and exit cards honor multiple durations and preserve user/zone tokens', async (t) =>
{
	const { device, fired, errors } = await setup(t, {
		person_entered_zone_for: [{ duration: 2, unit: 'seconds' }, { duration: 2, unit: 'seconds' }],
		person_left_zone_for: [{ duration: 3, unit: 'seconds' }, { duration: 1, unit: 'minutes' }],
		entered_zone_for: [duration('Home', 5)],
	});
	await device._applyZones(['Home']);
	assert.equal(fired.filter((event) => event.id === 'person_entered_zone').length, 1);
	t.mock.timers.tick(1999);
	await flush();
	assert.equal(fired.filter((event) => event.id === 'person_entered_zone_for').length, 0);
	t.mock.timers.tick(1);
	await flush();
	assert.deepEqual(fired.filter((event) => event.id === 'person_entered_zone_for'),
		[{ id: 'person_entered_zone_for', user: 'Test', zone: 'Home', durationMs: 2000 }]);
	t.mock.timers.tick(3000);
	await flush();
	assert.equal(fired.filter((event) => event.id === 'entered_zone_for').length, 1);
	await device._applyZones([]);
	assert.equal(fired.filter((event) => event.id === 'person_left_zone').length, 1);
	t.mock.timers.tick(2999);
	await flush();
	assert.equal(fired.filter((event) => event.id === 'person_left_zone_for').length, 0);
	t.mock.timers.tick(1);
	await flush();
	assert.equal(fired.filter((event) => event.id === 'person_left_zone_for').length, 1);
	t.mock.timers.tick(56999);
	await flush();
	assert.equal(fired.filter((event) => event.id === 'person_left_zone_for').length, 1);
	t.mock.timers.tick(1);
	await flush();
	assert.deepEqual(fired.filter((event) => event.id === 'person_left_zone_for'), [
		{ id: 'person_left_zone_for', user: 'Test', zone: 'Home', durationMs: 3000 },
		{ id: 'person_left_zone_for', user: 'Test', zone: 'Home', durationMs: 60000 },
	]);
	assert.deepEqual(errors, []);
});

test('app-level timers cancel on crossing back and remain independent for people and overlapping zones', async (t) =>
{
	const { device, createDevice, fired } = await setup(t, {
		person_entered_zone_for: [{ duration: 5, unit: 'seconds' }],
		person_left_zone_for: [{ duration: 5, unit: 'seconds' }],
	});
	const other = createDevice('Other');
	await device._applyZones(['Home', 'Work']);
	await other._applyZones(['Home']);
	t.mock.timers.tick(2000);
	await device._applyZones(['Work']);
	t.mock.timers.tick(3000);
	await flush();
	assert.deepEqual(fired.filter((event) => event.id === 'person_entered_zone_for').map((event) => [event.user, event.zone]),
		[['Test', 'Work'], ['Other', 'Home']]);
	await device._applyZones(['Home', 'Work']);
	t.mock.timers.tick(5000);
	await flush();
	assert.equal(fired.filter((event) => event.id === 'person_left_zone_for').length, 0);
	assert.deepEqual(fired.filter((event) => event.id === 'person_entered_zone_for').map((event) => [event.user, event.zone]),
		[['Test', 'Work'], ['Other', 'Home'], ['Test', 'Home']]);
});
