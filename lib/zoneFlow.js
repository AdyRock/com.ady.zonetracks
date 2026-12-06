'use strict';

function selectedZoneName(zone)
{
	const value = zone && typeof zone === 'object' ? (zone.id || zone.name) : zone;
	return String(value || '').trim().toLowerCase();
}

function zoneDurationMs(args)
{
	const duration = Number(args.duration);
	if (!Number.isFinite(duration) || duration <= 0 || !['seconds', 'minutes'].includes(args.unit))
	{
		throw new Error('Timed zone Flow requires a positive duration and seconds or minutes');
	}
	const milliseconds = duration * (args.unit === 'minutes' ? 60000 : 1000);
	if (!Number.isSafeInteger(Math.ceil(milliseconds)))
	{
		throw new Error('Timed zone Flow duration is too large');
	}
	return milliseconds;
}

module.exports = { selectedZoneName, zoneDurationMs };
