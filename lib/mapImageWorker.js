'use strict';

const { parentPort, workerData } = require('worker_threads');
const { getHeapStatistics } = require('v8');
const { renderUserMapImage, renderJourneyMapImage } = require('./mapImage');

let nextTileId = 0;
const pendingTiles = new Map();

parentPort.on('message', ({ id, buffer, error }) =>
{
	const pending = pendingTiles.get(id);
	if (!pending) return;
	pendingTiles.delete(id);
	if (error) pending.reject(error);
	else pending.resolve(buffer ? Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength) : null);
});

function fetchTileBuffer(zoom, tileX, tileY)
{
	return new Promise((resolve, reject) =>
	{
		const id = nextTileId++;
		pendingTiles.set(id, { resolve, reject });
		parentPort.postMessage({ type: 'tile', id, zoom, tileX, tileY });
	});
}

const render = workerData.type === 'user' ? renderUserMapImage : renderJourneyMapImage;
render({
	...workerData.options,
	fetchTileBuffer,
	onError: (error) => parentPort.postMessage({ type: 'tileError', error }),
}).then((buffer) =>
{
	// pngjs may return a pooled Buffer, whose backing store must not be transferred.
	const image = new Uint8Array(buffer.length);
	image.set(buffer);
	parentPort.postMessage({ type: 'result', buffer: image.buffer, heap: getHeapStatistics() }, [image.buffer]);
	parentPort.close();
}, (error) =>
{
	parentPort.postMessage({ type: 'renderError', error });
	parentPort.close();
});
