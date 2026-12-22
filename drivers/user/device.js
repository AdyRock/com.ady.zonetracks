'use strict';

const Homey = require('homey');
const { distanceMeters } = require('../../lib/geo');
const { filterLocation } = require('../../lib/filterLocation');
const { confirmZoneChange, isClearlyOutside } = require('../../lib/confirmZones');
const { renderUserMapImage, renderJourneyMapImage, buildRecentJourneys } = require('../../lib/mapImage');
const { readTrack, splitTrack } = require('../../lib/trackStorage');
const { selectedZoneName, zoneDurationMs } = require('../../lib/zoneFlow');

const TRACK_MIN_DISTANCE_METERS = 50;
const TRACK_MAX_POINTS = 1000;
const SPEED_STALE_MS = 60 * 1000;
const LOCATION_REQUEST_DELAY_MS = 30 * 1000;
const MAP_REFRESH_DELAY_MS = 15 * 1000;
const MAP_REFRESH_MEMORY_PAUSE_MS = 5 * 60 * 1000;
const KMH_TO_MPH = 0.621371;
const JOURNEY_IMAGE_COUNT = 2;
// Broker reconnects/app restarts can replay a whole backlog of queued or retained location
// reports at once, each looking like a real transition relative to the reset in-memory
// debounce state. Treat every zone change seen in this window after (re)start as a resync.
const ZONE_SYNC_GRACE_MS = 2 * 60 * 1000;

module.exports = class UserDevice extends Homey.Device
{

	// A class field so it's set the instant the device object is constructed, NOT just once
	// onInit runs - MQTT location reports can reach _considerZoneChange (via the app/driver's
	// device list) before this device's own onInit has had a chance to execute.
	zoneSyncGraceUntil = Date.now() + ZONE_SYNC_GRACE_MS;
	timedZoneEvents = new Map();

	async onInit()
	{
		this.log(`User device initialized: ${this.getName()} (${this.getData().id})`);
		this.speedStaleTimer = null;
		this.locationRequestTimer = null;
		this.mapRefreshTimer = null;
		this.mapRefreshPausedUntil = 0;
		this.latestVelocityKmh = null;
		this.pendingLocation = null;
		this.pendingZoneChange = null;
		this.trackHistory = readTrack(this.getStoreValue('track'), this.getStoreValue('trackArchive'));
		// Zone changes seen before this time just resync to the current zone, they must never
		// re-fire entered/left flows for transitions that happened/queued while the app was down.
		this.zoneSyncGraceUntil = Date.now() + ZONE_SYNC_GRACE_MS;

		if (!this.hasCapability('speed'))
		{
			await this.addCapability('speed');
		}
		await this.updateSpeedUnit();

		if (!this.getSetting('userId'))
		{
			// First run after pairing: seed the editable userId from the immutable device id.
			await this.setSettings({ userId: this.getData().id }).catch(this.error);
		}
		await this.homey.app.restoreImportedUser(this).catch(this.error);
		await this._initializeZonesFromLastCoordinates();

		await this._loadTrackingSettings();
		await this.replaceTrackHistory(this.getTrackHistory());
		this.onAppSettingsChanged = () => this._loadTrackingSettings().catch(this.error);
		this.homey.settings.on('set', this.onAppSettingsChanged);
		await this._setupImages().catch(this.error);
		await this._refreshHttpEndpoint().catch(this.error);
		this.homey.app.requestUserLocation(this);
	}

	async onUninit()
	{
		this._clearTimedZoneEvents();
		this._clearGraceFlush();
		if (this.speedStaleTimer)
		{
			clearTimeout(this.speedStaleTimer);
		}
		if (this.locationRequestTimer)
		{
			clearTimeout(this.locationRequestTimer);
		}
		if (this.mapRefreshTimer)
		{
			clearTimeout(this.mapRefreshTimer);
		}
		if (this.onAppSettingsChanged)
		{
			this.homey.settings.off('set', this.onAppSettingsChanged);
		}
		this.trackHistory = null;
	}

	async onDeleted()
	{
		this._clearTimedZoneEvents();
		this._clearGraceFlush();
		for (const image of [this.mapImage, ...(this.journeyImages || [])])
		{
			if (image)
			{
				await image.unregister().catch(this.error);
			}
		}
		this.mapImage = null;
		this.journeyImages = [];
		this.trackHistory = null;
	}

	async _createImage(render)
	{
		const image = await this.homey.images.createImage();
		image.setStream(async (stream) =>
		{
			let buffer;
			try
			{
				buffer = await render();
				stream.contentType = 'image/png';
				stream.contentLength = buffer.length;
				stream.filename = `${this.getData().id}.png`;
				stream.write(buffer);
				stream.end();
			}
			finally
			{
				buffer = null;
			}
		});

		return image;
	}

	/**
	 * Registers this user's live map picture plus one picture per recent journey. Images are only
	 * rendered when Homey pulls the stream, so nothing is drawn while no one is looking.
	 */
	async _setupImages()
	{
		this.mapImage = await this._createImage(() => renderUserMapImage({
			location: this.getStoreValue('lastLocation'),
			track: this.getTrackHistory(),
			journeyGapMinutes: Number(this.homey.settings.get('journeyGapMinutes')) || 30,
			zone: this.getCapabilityValue('zone'),
			speed: this.getCapabilityValue('speed'),
			useMiles: this.homey.settings.get('speedUnit') === 'mph',
			onError: (err) => this.error('Map tile failed', err),
		}));
		await this.setCameraImage('map', this.homey.__('device.mapImage'), this.mapImage);

		// getTimezone() returns a plain string on some Homey versions and a promise on others.
		try
		{
			this.timezone = await this.homey.clock.getTimezone();
		} catch (err)
		{
			this.timezone = undefined;
		}

		this.journeyImages = [];
		for (let index = 0; index < JOURNEY_IMAGE_COUNT; index++)
		{
			this.journeyImages.push(await this._createImage(() => renderJourneyMapImage({
				journey: this._listJourneys()[index],
				useMiles: this.homey.settings.get('speedUnit') === 'mph',
				onError: (err) => this.error('Map tile failed', err),
			})));
		}
		await this._syncJourneyImages();
	}

	_listJourneys()
	{
		const gapMinutes = Number(this.homey.settings.get('journeyGapMinutes')) || 30;
		// Oldest first, so reading down the list follows the user forwards in time.
		return buildRecentJourneys(this.getTrackHistory(), gapMinutes * 60 * 1000, JOURNEY_IMAGE_COUNT)
			.reverse();
	}

	/**
	 * Slot N always shows the Nth oldest of the recent journeys, so every title has to be
	 * rewritten once a new journey starts (or an old one is trimmed off the track).
	 */
	async _syncJourneyImages(refreshNewest = true)
	{
		const journeys = this._listJourneys().map((journey) => ({ journey, zones: this._journeyZoneLabel(journey) }));
		const signature = journeys.map((entry) => `${entry.journey.start}:${entry.zones}`).join('|');
		const shifted = signature !== this.journeySignature;
		this.journeySignature = signature;

		for (let index = 0; index < journeys.length; index++)
		{
			if (shifted)
			{
				const { journey, zones } = journeys[index];
				const title = `${this.homey.__('device.journeyImage')} ${this._formatJourneyStart(journey)}${zones ? ` (${zones})` : ''}`;
				await this.setCameraImage(`journey${index}`, title, this.journeyImages[index]).catch(this.error);
			}
			// Only the newest journey gains points; re-pulling the older, unchanged ones would just
			// cost tile fetches.
			if (shifted || (refreshNewest && index === journeys.length - 1))
			{
				await this.journeyImages[index].update().catch(this.error);
			}
		}
	}

	/**
	 * "Home → Work" for a journey that both starts and ends in a known zone. Either side is left
	 * off when the user wasn't in a zone there, and a round trip just names the one zone.
	 */
	_journeyZoneLabel(journey)
	{
		const first = journey.points[0];
		const last = journey.points[journey.points.length - 1];
		const from = this._findWaypointZones(first.lat, first.lon)[0];
		const to = this._findWaypointZones(last.lat, last.lon)[0];

		if (from && to)
		{
			return from === to ? from : `${from} → ${to}`;
		}
		if (from)
		{
			return `${from} →`;
		}
		if (to)
		{
			return `→ ${to}`;
		}

		return '';
	}

	_formatJourneyStart(journey)
	{
		try
		{
			return new Intl.DateTimeFormat('en-GB', {
				day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: this.timezone,
			}).format(new Date(journey.start));
		} catch (err)
		{
			return new Date(journey.start).toLocaleString();
		}
	}

	_refreshMapImage()
	{
		if (Date.now() < this.mapRefreshPausedUntil) return;
		if (this.mapRefreshTimer) return;
		this.mapRefreshTimer = setTimeout(() =>
		{
			this.mapRefreshTimer = null;
			if (this.mapImage)
			{
				this.mapImage.update().catch(this.error);
			}
			if (this.journeyImages && this.journeyImages.length)
			{
				this._syncJourneyImages(false).catch(this.error);
			}
		}, MAP_REFRESH_DELAY_MS);
	}

	pauseMapImageRefreshes()
	{
		this.mapRefreshPausedUntil = Date.now() + MAP_REFRESH_MEMORY_PAUSE_MS;
		if (this.mapRefreshTimer)
		{
			clearTimeout(this.mapRefreshTimer);
			this.mapRefreshTimer = null;
		}
	}

	_scheduleLocationRequest(velocity)
	{
		if (this.locationRequestTimer)
		{
			clearTimeout(this.locationRequestTimer);
			this.locationRequestTimer = null;
		}

		if (typeof velocity !== 'number' || !Number.isFinite(velocity) || velocity <= 0)
		{
			// A user who stops just outside a zone would otherwise never send the reports needed
			// to confirm they left it.
			if (!this.pendingZoneChange)
			{
				return;
			}
		}

		this.locationRequestTimer = setTimeout(() =>
		{
			this.locationRequestTimer = null;
			this.homey.app.requestUserLocation(this);
			this._checkWaypointZoneFallback().catch(this.error);
		}, LOCATION_REQUEST_DELAY_MS);
	}

	_regionsFromFix(location)
	{
		const reported = Array.isArray(location.regions) ? location.regions : [];
		const inferred = this._findWaypointZones(location.lat, location.lon);
		if (!reported.length || typeof location.lat !== 'number' || typeof location.lon !== 'number')
		{
			return reported.length ? reported : inferred;
		}

		const waypoints = this.homey.app.listWaypoints(this.getData().id);
		const kept = reported.filter((name) =>
		{
			const waypoint = waypoints.find((item) => String(item.desc).toLowerCase() === String(name).toLowerCase());
			if (!waypoint || typeof waypoint.lat !== 'number' || typeof waypoint.lon !== 'number')
			{
				return true;
			}
			const distance = distanceMeters(location.lat, location.lon, waypoint.lat, waypoint.lon);
			return !isClearlyOutside(distance, waypoint.rad);
		});
		return kept.length ? kept : inferred;
	}

	_leaveIsClear(location, currentZones, proposedRegions)
	{
		if (typeof location.lat !== 'number' || typeof location.lon !== 'number')
		{
			return false;
		}
		const proposed = new Set(proposedRegions.map((zone) => String(zone).trim().toLowerCase()).filter(Boolean));
		const leaving = currentZones.filter((zone) => !proposed.has(zone.toLowerCase()));
		if (!leaving.length)
		{
			return false;
		}
		const waypoints = this.homey.app.listWaypoints(this.getData().id);
		return leaving.every((name) =>
		{
			const waypoint = waypoints.find((item) => String(item.desc).toLowerCase() === name.toLowerCase());
			if (!waypoint || typeof waypoint.lat !== 'number' || typeof waypoint.lon !== 'number')
			{
				return false;
			}
			return isClearlyOutside(
				distanceMeters(location.lat, location.lon, waypoint.lat, waypoint.lon),
				waypoint.rad,
			);
		});
	}

	_findWaypointZones(lat, lon)
	{
		if (typeof lat !== 'number' || typeof lon !== 'number')
		{
			return [];
		}

		return this.homey.app.listWaypoints(this.getData().id)
			.filter((waypoint) => typeof waypoint.lat === 'number'
				&& typeof waypoint.lon === 'number'
				&& distanceMeters(lat, lon, waypoint.lat, waypoint.lon) <= (Number(waypoint.rad) || 100))
			.map((waypoint) => waypoint.desc);
	}

	async _initializeZonesFromLastCoordinates()
	{
		if (this.getCapabilityValue('zone') !== null && this.getCapabilityValue('alarm_presence') !== null)
		{
			return;
		}

		const coordinates = String(this.getCapabilityValue('last_coordinates') || '').split(',').map(Number);
		if (coordinates.length !== 2 || !coordinates.every(Number.isFinite))
		{
			return;
		}

		const regions = this._findWaypointZones(coordinates[0], coordinates[1]);
		const zone = regions.length ? regions.join(', ') : 'Unknown';
		const isHome = regions.some((region) => this._getPresenceZones().includes(region.toLowerCase()));
		await this.setCapabilityValue('zone', zone).catch(this.error);
		await this.setCapabilityValue('alarm_presence', isHome).catch(this.error);
		this.log(`Initialized zone from last coordinates: ${zone}`);
	}

	async _checkWaypointZoneFallback()
	{
		const location = this.getStoreValue('lastLocation');
		if (!location || (Array.isArray(location.regions) && location.regions.length))
		{
			return;
		}

		const inferredRegions = this._findWaypointZones(location.lat, location.lon);
		if (inferredRegions.length)
		{
			await this._considerZoneChange(inferredRegions);
			this.log(`Inferred zone from last coordinates: ${inferredRegions.join(', ')}`);
		}
	}

	_getCurrentZones()
	{
		return String(this.getCapabilityValue('zone') || '')
			.split(',')
			.map((zone) => zone.trim())
			.filter((zone) => zone && zone !== 'Unknown');
	}

	_clearGraceFlush()
	{
		if (this.graceFlushTimer)
		{
			clearTimeout(this.graceFlushTimer);
			this.graceFlushTimer = null;
		}
	}

	_zoneNames(value)
	{
		return String(value || '')
			.split(',')
			.map((zone) => zone.trim())
			.filter((zone) => zone && zone.toLowerCase() !== 'unknown');
	}

	async _considerZoneChange(regions, { immediateLeave = false } = {})
	{
		if (Date.now() < this.zoneSyncGraceUntil)
		{
			// Resync to whatever the phone reports right now, without treating each queued
			// report as a transition. Remember the name from before the burst and emit the
			// net change once, when the window ends.
			if (this.zoneBeforeGrace === undefined)
			{
				this.zoneBeforeGrace = this.getCapabilityValue('zone');
			}
			this.pendingZoneChange = null;
			await this._applyZones(regions, { silent: true });
			this._scheduleGraceFlush();
			return;
		}

		await this._flushGraceTransition();

		const decision = confirmZoneChange(
			this._getCurrentZones(),
			regions,
			this.pendingZoneChange,
			{ immediate: immediateLeave },
		);
		this.pendingZoneChange = decision.pendingChange;
		if (decision.shouldApply)
		{
			await this._applyZones(regions);
		} else if (decision.pendingChange !== null)
		{
			this.log(`Waiting for confirmation before changing zones to: ${regions.join(', ') || 'Unknown'}`);
		}
	}

	async _applyZones(regions, { silent = false } = {})
	{
		const zone = regions.length ? regions.join(', ') : 'Unknown';
		const isHome = regions.some((region) => this._getPresenceZones().includes(region.toLowerCase()));
		const previousZones = this._getCurrentZones();

		await this.setCapabilityValue('zone', zone).catch(this.error);
		await this.setCapabilityValue('alarm_presence', isHome).catch(this.error);

		if (silent)
		{
			this._clearTimedZoneEvents();
			if (previousZones.join(',') !== regions.join(','))
			{
				this.log(`Resynced zone to ${zone} on startup without triggering flows`);
			}
			return;
		}

		await this._triggerZoneFlows(previousZones, regions);
	}

	_scheduleGraceFlush()
	{
		if (this.graceFlushTimer)
		{
			return;
		}
		const delay = Math.max(0, this.zoneSyncGraceUntil - Date.now());
		this.graceFlushTimer = setTimeout(() =>
		{
			this.graceFlushTimer = null;
			this._flushGraceTransition().catch((err) => this.error('Failed to finish startup zone resync', err));
		}, delay);
	}

	async _flushGraceTransition()
	{
		if (this.zoneBeforeGrace === undefined || Date.now() < this.zoneSyncGraceUntil)
		{
			return;
		}
		const before = this._zoneNames(this.zoneBeforeGrace);
		this.zoneBeforeGrace = undefined;
		this._clearGraceFlush();
		const after = this._zoneNames(this.getCapabilityValue('zone'));
		const afterSet = new Set(after.map((zone) => zone.toLowerCase()));
		const same = before.length === after.length
			&& before.every((zone) => afterSet.has(zone.toLowerCase()));
		if (same)
		{
			return;
		}
		await this._triggerZoneFlows(before, after);
	}

	async _triggerZoneFlows(previousZones, regions)
	{
		const currentZoneSet = new Set(regions.map((region) => region.toLowerCase()));
		const previousZoneSet = new Set(previousZones.map((previous) => previous.toLowerCase()));
		const enteredZones = regions.filter((current) => !previousZoneSet.has(current.toLowerCase()));
		const leftZones = previousZones.filter((previous) => !currentZoneSet.has(previous.toLowerCase()));
		for (const [event, zones] of [['entered', enteredZones], ['left', leftZones]])
		{
			for (const changedZone of zones)
			{
				for (const appLevel of [false, true])
				{
					this._scheduleTimedZoneEvent(event, changedZone, appLevel)
						.catch((err) => this.error('Failed to schedule timed zone Flow', err));
				}
			}
		}
		for (const enteredZone of enteredZones)
		{
			const triggerCard = this.homey.flow.getDeviceTriggerCard('entered_zone');
			await triggerCard.trigger(this, { zone: enteredZone }, { zone: enteredZone });
			await this.homey.app.triggerPersonZoneEvent('entered', this.getName(), enteredZone);
		}
		for (const leftZone of leftZones)
		{
			const triggerCard = this.homey.flow.getDeviceTriggerCard('left_zone');
			await triggerCard.trigger(this, { zone: leftZone }, { zone: leftZone });
			await this.homey.app.triggerPersonZoneEvent('left', this.getName(), leftZone);
		}
	}

	_clearTimedZoneEvents()
	{
		for (const entry of this.timedZoneEvents.values())
		{
			for (const timer of entry.timers) clearTimeout(timer);
		}
		this.timedZoneEvents.clear();
	}

	async _scheduleTimedZoneEvent(event, zone, appLevel = false)
	{
		const zoneName = selectedZoneName(zone);
		const key = `${appLevel ? 'person' : 'device'}:${zoneName}`;
		const previous = this.timedZoneEvents.get(key);
		if (previous)
		{
			for (const timer of previous.timers) clearTimeout(timer);
		}
		const entry = { timers: new Set(), startedAt: Date.now() };
		this.timedZoneEvents.set(key, entry);
		try
		{
			const card = appLevel
				? this.homey.flow.getTriggerCard(`person_${event}_zone_for`)
				: this.homey.flow.getDeviceTriggerCard(`${event}_zone_for`);
			const argumentValues = await (appLevel ? card.getArgumentValues() : card.getArgumentValues(this));
			if (this.timedZoneEvents.get(key) !== entry) return;
			const durations = new Set(argumentValues
				.filter((args) => appLevel || selectedZoneName(args.zone) === zoneName)
				.map(zoneDurationMs));
			if (!durations.size)
			{
				this.timedZoneEvents.delete(key);
				return;
			}
			for (const durationMs of durations)
			{
				const deadline = entry.startedAt + durationMs;
				const schedule = () =>
				{
					// Node clamps longer timeouts to 1 ms, so wait in chunks for long durations.
					const timer = setTimeout(() =>
					{
						entry.timers.delete(timer);
						if (this.timedZoneEvents.get(key) !== entry) return;
						if (Date.now() < deadline)
						{
							schedule();
							return;
						}
						if (!entry.timers.size) this.timedZoneEvents.delete(key);
						const state = { zone, durationMs };
						const triggered = appLevel
							? card.trigger({ user: this.getName(), zone }, state)
							: card.trigger(this, { zone }, state);
						triggered
							.catch((err) => this.error('Failed to trigger timed zone Flow', err));
					}, Math.min(Math.max(0, deadline - Date.now()), 2147483647));
					entry.timers.add(timer);
				};
				schedule();
			}
		}
		catch (err)
		{
			if (this.timedZoneEvents.get(key) === entry) this.timedZoneEvents.delete(key);
			throw err;
		}
	}

	async updateSpeedUnit()
	{
		const useMph = this.homey.settings.get('speedUnit') === 'mph';
		await this.setCapabilityOptions('speed', { units: useMph ? 'mph' : 'km/h' }).catch(this.error);

		if (typeof this.latestVelocityKmh === 'number')
		{
			const speed = useMph ? this.latestVelocityKmh * KMH_TO_MPH : this.latestVelocityKmh;
			await this.setCapabilityValue('speed', speed).catch(this.error);
		} else
		{
			await this.setCapabilityValue('speed', null).catch(this.error);
		}
	}

	async _updateSpeed(velocity)
	{
		if (typeof velocity !== 'number' || !Number.isFinite(velocity))
		{
			return;
		}

		this.latestVelocityKmh = velocity;
		if (this.speedStaleTimer)
		{
			clearTimeout(this.speedStaleTimer);
		}
		await this.updateSpeedUnit();
		this.speedStaleTimer = setTimeout(() =>
		{
			this.latestVelocityKmh = null;
			this.speedStaleTimer = null;
			this.setCapabilityValue('speed', null).catch(this.error);
			this._refreshMapImage();
			this.homey.api.realtime('tracks_updated', null);
		}, SPEED_STALE_MS);
	}

	/**
	 * The OwnTracks-facing identifier used for matching location reports and building the HTTP
	 * endpoint URL. Editable via the "userId" setting, independent of the immutable device id.
	 * @returns {string}
	 */
	getUserId()
	{
		return this.getSetting('userId') || this.getData().id;
	}

	async _getLocalTimestamp()
	{
		try
		{
			const timezone = this.homey.clock && typeof this.homey.clock.getTimezone === 'function'
				? await this.homey.clock.getTimezone()
				: undefined;
			return new Intl.DateTimeFormat('en-GB', {
				dateStyle: 'short',
				timeStyle: 'medium',
				timeZone: timezone || undefined,
			}).format(new Date());
		} catch (err)
		{
			return new Date().toLocaleString();
		}
	}

	/**
	 * Recomputes the read-only "HTTP endpoint URL" field from the current userId setting.
	 */
	async _refreshHttpEndpoint()
	{
		const homeyId = await this.homey.cloud.getHomeyId();

		await this.setSettings({
			httpEndpoint: `https://homey-${homeyId}.connect.athom.com/api/app/com.ady.zonetracks/events/${this.getUserId()}`,
		});
	}

	/**
	 * Validates a changed "userId" setting (must be non-empty and unique) and schedules the
	 * derived "HTTP endpoint URL" field to be refreshed afterwards. Homey doesn't allow calling
	 * setSettings() again while this save is still pending, so _refreshHttpEndpoint() is
	 * deferred until just after this handler returns.
	 * @param {{ oldSettings: object, newSettings: object, changedKeys: string[] }} event
	 */
	async onSettings({ newSettings, changedKeys })
	{
		if (changedKeys.includes('userId'))
		{
			const newUserId = (newSettings.userId || '').trim();
			if (!newUserId)
			{
				throw new Error('User ID cannot be empty');
			}

			const conflict = this.homey.drivers.getDriver('user').getDevices()
				.some((candidate) => candidate.getData().id !== this.getData().id && candidate.getUserId() === newUserId);
			if (conflict)
			{
				throw new Error(`User ID "${newUserId}" is already in use by another user`);
			}
		}

		if (changedKeys.includes('userId') || changedKeys.includes('httpEndpoint'))
		{
			// httpEndpoint is a copy-friendly text field but must stay derived/read-only, so any
			// direct edit to it is overwritten right back to the computed value.
			setImmediate(() => this._refreshHttpEndpoint().catch(this.error));
		}
	}

	/**
	 * Applies an incoming OwnTracks location report to this device's capabilities.
	 * A region matching the "Presence zones" setting (default "Home", case-insensitive) is
	 * treated as the user being present.
	 * @param {{ regions?: string[], battery?: number, velocity?: number, lat?: number, lon?: number, accuracy?: number, timestamp?: number }} location
	 */
	async updateFromLocation(location)
	{
		const filtered = filterLocation(location, this.getStoreValue('lastLocation'), this.pendingLocation);
		this.pendingLocation = filtered.pendingLocation;
		if (!filtered.accepted)
		{
			this.log(`Ignored location fix: ${filtered.reason}`);
			return;
		}

		const regions = this._regionsFromFix(location);
		const immediateLeave = this._leaveIsClear(location, this._getCurrentZones(), regions);

		// Scheduled after the zone decision so a pending change can keep the polling alive.
		await this._considerZoneChange(regions, { immediateLeave });
		this._scheduleLocationRequest(location.velocity);
		await this.setCapabilityValue('last_seen', await this._getLocalTimestamp()).catch(this.error);
		if (typeof location.lat === 'number' && typeof location.lon === 'number')
		{
			await this.setCapabilityValue('last_coordinates', `${location.lat}, ${location.lon}`).catch(this.error);
		}

		if (typeof location.battery === 'number')
		{
			await this.setCapabilityValue('measure_battery', location.battery).catch(this.error);
		}
		await this._updateSpeed(location.velocity);

		// The phone's own region list, not the inferred zones. An empty list is what lets the
		// waypoint fallback run; the name reportedRegions used to be declared above and the
		// store write threw once that declaration moved into _regionsFromFix.
		const reportedRegions = Array.isArray(location.regions) ? location.regions : [];
		await this.setStoreValue('lastLocation', {
			lat: location.lat,
			lon: location.lon,
			accuracy: location.accuracy,
			velocity: location.velocity,
			regions: reportedRegions,
			timestamp: location.timestamp,
			receivedAt: Date.now(),
		}).catch(this.error);

		if (location.topic)
		{
			await this.setStoreValue('lastTopic', location.topic).catch(this.error);
		}

		if (location.trackerId)
		{
			await this.setStoreValue('lastTrackerId', location.trackerId).catch(this.error);
		}

		await this._recordTrackPoint(location).catch(this.error);
		this._refreshMapImage();
		this.homey.api.realtime('tracks_updated', null);
	}

	async _loadTrackingSettings()
	{
		this.trackMinDistance = Number(this.homey.settings.get('trackMinDistance')) || TRACK_MIN_DISTANCE_METERS;
		const newMaxPoints = Number(this.homey.settings.get('trackMaxPoints')) || TRACK_MAX_POINTS;
		if (newMaxPoints !== this.trackMaxPoints)
		{
			this.trackMaxPoints = newMaxPoints;
			await this.trimTrackToMaxPoints();
		} else
		{
			this.trackMaxPoints = newMaxPoints;
		}
	}

	async trimTrackToMaxPoints(maxPoints = this.trackMaxPoints)
	{
		const track = this.getTrackHistory();
		const removedPoints = Math.max(0, track.length - maxPoints);
		if (removedPoints > 0)
		{
			const retainedTrack = track.slice(-maxPoints);
			await this.replaceTrackHistory(retainedTrack, maxPoints);
			this.homey.api.realtime('tracks_updated', null);
		}
		return removedPoints;
	}

	getTrackHistory()
	{
		if (!this.trackHistory)
		{
			this.trackHistory = readTrack(this.getStoreValue('track'), this.getStoreValue('trackArchive'));
		}
		return this.trackHistory;
	}

	releaseTrackHistoryCache()
	{
		this.trackHistory = null;
	}

	async replaceTrackHistory(track, maxPoints = this.trackMaxPoints)
	{
		const gapMinutes = Number(this.homey.settings.get('journeyGapMinutes')) || 30;
		const stored = splitTrack(
			track,
			gapMinutes * 60 * 1000,
			maxPoints || TRACK_MAX_POINTS,
			{ normalized: true },
		);
		// Archive first: an interrupted write can temporarily duplicate points, which readTrack
		// removes, rather than losing the previous active journey.
		await this.setStoreValue('trackArchive', stored.archive);
		await this.setStoreValue('track', stored.active);
		this.trackHistory = stored.points;
	}

	/**
	 * Appends a track point when the user has moved far enough since the last recorded point,
	 * capping the stored history to trackMaxPoints, and pushes a realtime update for the
	 * settings page's Map tab. The required distance grows with speed (base distance plus the
	 * current speed in km/h), so fast journeys don't flood the track with closely-spaced points.
	 * @param {{ lat?: number, lon?: number, accuracy?: number, velocity?: number, timestamp?: number }} location
	 */
	async _recordTrackPoint(location)
	{
		if (typeof location.lat !== 'number' || typeof location.lon !== 'number')
		{
			return;
		}

		const track = this.getTrackHistory();
		// OwnTracks flushes fixes that were queued while offline, so a report isn't always
		// newer than the last one recorded.
		const last = track[track.length - 1] || null;
		const speedKmh = typeof location.velocity === 'number' && Number.isFinite(location.velocity) && location.velocity > 0
			? location.velocity
			: 0;
		const requiredDistance = this.trackMinDistance + speedKmh;
		const moved = !last || distanceMeters(last.lat, last.lon, location.lat, location.lon) >= requiredDistance;

		if (!moved)
		{
			return;
		}

		const point = {
			lat: location.lat,
			lon: location.lon,
			accuracy: location.accuracy,
			velocity: location.velocity,
			timestamp: location.timestamp || Date.now(),
		};
		const nextTrack = [...track];
		const pointTimestamp = point.timestamp || 0;
		let insertionIndex = nextTrack.length;
		while (insertionIndex > 0
			&& (nextTrack[insertionIndex - 1].timestamp || 0) > pointTimestamp)
		{
			insertionIndex--;
		}
		// Keep late fixes in timestamp order without sorting the whole track again.
		nextTrack.splice(insertionIndex, 0, point);
		if (nextTrack.length > this.trackMaxPoints) nextTrack.splice(0, nextTrack.length - this.trackMaxPoints);

		await this.replaceTrackHistory(nextTrack);
	}

	/**
	 * Reads the "Presence zones" setting into a lowercased list, defaulting to ["home"].
	 * @returns {string[]}
	 */
	_getPresenceZones()
	{
		const raw = this.getSetting('presenceZones');
		const zones = (raw || '')
			.split(',')
			.map((zone) => zone.trim().toLowerCase())
			.filter(Boolean);

		return zones.length ? zones : ['home'];
	}

	/**
	 * Builds this user's OwnTracks "card" (name + avatar) and last known "location" entries,
	 * used to populate every location report's response so all users see each other on the map.
	 * @returns {Promise<object[]>}
	 */
	async getFriendPayload()
	{
		const topic = this.getStoreValue('lastTopic');
		const topicDevice = topic && topic.split('/').filter(Boolean).pop();
		const tid = this.getStoreValue('lastTrackerId') || (topicDevice && topicDevice.slice(-2).toUpperCase()) || this.getUserId().slice(-2).toUpperCase();
		const entries = [];

		// OwnTracks parses the whole HTTP response array in one go, so a single malformed entry
		// makes it discard everything - including the zone sync. Only emit complete entries.
		if (!tid)
		{
			return entries;
		}

		const face = await this.getAvatarBase64();
		if (face)
		{
			entries.push({ _type: 'card', name: this.getName(), tid, face });
		}

		const lastLocation = this.getStoreValue('lastLocation');
		if (lastLocation && Number.isFinite(lastLocation.lat) && Number.isFinite(lastLocation.lon))
		{
			const entry = {
				_type: 'location',
				tid,
				lat: lastLocation.lat,
				lon: lastLocation.lon,
				tst: Math.round((lastLocation.timestamp || Date.now()) / 1000),
			};
			if (Number.isFinite(lastLocation.accuracy))
			{
				entry.acc = Math.round(lastLocation.accuracy);
			}
			entries.push(entry);
		}

		return entries;
	}

	/**
	 * Returns this user's uploaded avatar as base64 (set via the app settings page), or null.
	 * @returns {Promise<string|null>}
	 */
	async getAvatarBase64()
	{
		return this.getStoreValue('avatarBase64') || null;
	}

	/**
	 * Stores an uploaded avatar image (base64, no data-URI prefix) directly on the device.
	 * @param {string} base64
	 */
	async setUploadedAvatar(base64)
	{
		await this.setStoreValue('avatarBase64', base64);
	}

};
