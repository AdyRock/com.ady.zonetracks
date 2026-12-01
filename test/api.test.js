'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const api = require('../api');

test('memory diagnostics remain useful when Homey cannot read process RSS', async (t) =>
{
	t.mock.method(process, 'memoryUsage', () =>
	{
		throw new Error('ENOENT: no such file or directory, uv_resident_set_memory');
	});

	const stats = await api.getMemoryStats();
	assert.equal(stats.memory, null);
	assert.match(stats.memoryError, /uv_resident_set_memory/);
	assert.ok(stats.heapMiB.used_heap_size > 0);
	assert.ok(stats.heapMiB.total_heap_size >= stats.heapMiB.used_heap_size);
	assert.equal(stats.runtime.node, process.version);
	assert.equal(stats.rendering.active, 0);
	assert.equal(stats.rendering.queued, 0);
	assert.equal(stats.tileCache.memoryCacheBytes, 0);
});
