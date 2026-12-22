'use strict';

const Homey = require('homey');
const { selectedZoneName, zoneDurationMs } = require('../../lib/zoneFlow');

module.exports = class UserDriver extends Homey.Driver
{

	async onInit()
	{
		const autocompleteZones = async (query, args) =>
		{
			const search = String(query || '').toLowerCase();
			const deviceId = args && args.device && args.device.getData().id;
			return this.homey.app.listWaypoints(deviceId)
				.filter((waypoint) => waypoint.desc.toLowerCase().includes(search))
				.map((waypoint) => ({ name: waypoint.desc, id: waypoint.desc }));
		};
		for (const cardId of ['entered_zone', 'left_zone', 'zone_changed', 'entered_zone_for', 'left_zone_for'])
		{
			const triggerCard = this.homey.flow.getDeviceTriggerCard(cardId);
			triggerCard.registerArgumentAutocompleteListener('zone', autocompleteZones);
			triggerCard.registerRunListener(async (args, state) =>
			{
				const sameZone = selectedZoneName(args.zone) === selectedZoneName(state && state.zone);
				return cardId.endsWith('_for')
					? sameZone && zoneDurationMs(args) === state.durationMs
					: sameZone;
			});
		}

		const conditionCard = this.homey.flow.getConditionCard('zone_is');
		conditionCard.registerArgumentAutocompleteListener('zone', autocompleteZones);
		conditionCard.registerRunListener(async (args) =>
		{
			const currentZoneValue = args.device.getCapabilityValue('zone');
			const currentZones = String(Array.isArray(currentZoneValue) ? currentZoneValue.join(',') : currentZoneValue || '')
				.split(',')
				.map((zone) => zone.trim().toLowerCase())
				.filter(Boolean);
			const selectedZone = selectedZoneName(args.zone);
			return currentZones.includes(selectedZone);
		});
	}

	async onPair(session)
	{
		let pairDetails = { name: null, userId: null };
		let deviceCreated = false;

		session.setHandler('getHomeyId', async () => this.homey.cloud.getHomeyId());
		session.setHandler('getImportedUsers', async () => this.homey.app.listImportedUsers());
		session.setHandler('setPairDetails', async (details) =>
		{
			pairDetails = details;
		});
		session.setHandler('getPairSetup', async () => ({
			connectionMethod: this.homey.settings.get('connectionMethod') || 'http',
			deviceCreated,
			...pairDetails,
		}));
		session.setHandler('setPairDeviceCreated', async () =>
		{
			deviceCreated = true;
		});
	}

};
