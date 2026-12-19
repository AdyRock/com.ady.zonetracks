'use strict';

const REQUIRED_CONFIRMATIONS = 3;
// A fix farther out than this many radii has left. One radius past the edge still
// needs the confirming reports, because GPS jitter sits on the border.
const CLEAR_LEAVE_FACTOR = 2;

function normalizeZones(regions)
{
	return [...new Set((Array.isArray(regions) ? regions : [])
		.map((region) => String(region).trim().toLowerCase())
		.filter(Boolean))]
		.sort();
}

function zoneSignature(regions)
{
	return normalizeZones(regions).join('\n');
}

function isClearlyOutside(distance, radius)
{
	const rad = Number(radius);
	const limit = (Number.isFinite(rad) && rad > 0 ? rad : 100) * CLEAR_LEAVE_FACTOR;
	return Number.isFinite(distance) && distance > limit;
}

function confirmZoneChange(currentRegions, proposedRegions, pendingChange, options = {})
{
	const currentSignature = zoneSignature(currentRegions);
	const proposedSignature = zoneSignature(proposedRegions);

	if (proposedSignature === currentSignature)
	{
		return { shouldApply: false, pendingChange: null };
	}

	// Arriving somewhere is applied straight away, because a user who has just arrived usually
	// stops and their phone may not report again for a long time. Only leaving is debounced:
	// someone genuinely leaving keeps moving, so the confirming reports do keep coming.
	const currentZones = new Set(normalizeZones(currentRegions));
	if (normalizeZones(proposedRegions).some((zone) => !currentZones.has(zone)))
	{
		return { shouldApply: true, pendingChange: null };
	}

	const confirmationCount = pendingChange && pendingChange.signature === proposedSignature
		? pendingChange.confirmationCount + 1
		: 1;
	// A fix already far outside the circle is not waiting around for two more reports.
	if (options.immediate || confirmationCount >= REQUIRED_CONFIRMATIONS)
	{
		return { shouldApply: true, pendingChange: null };
	}

	return {
		shouldApply: false,
		pendingChange: { signature: proposedSignature, confirmationCount },
	};
}

module.exports = { confirmZoneChange, isClearlyOutside, CLEAR_LEAVE_FACTOR };