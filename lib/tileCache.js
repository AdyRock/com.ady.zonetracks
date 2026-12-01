'use strict';

const fs = require('fs').promises;
const path = require('path');
const { randomUUID } = require('crypto');

const MAX_TILES = 256;
const DIRECTORY_SETTING = 'mapTileCacheDirectory';
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const DIRECTORY_PATTERN = new RegExp(`^${UUID}$`, 'i');
const TILE_FILE_PATTERN = new RegExp(`^${UUID}\\.png$`, 'i');

class TileCache
{

	constructor(settings, userdataPath = path.join(path.sep, 'userdata'))
	{
		this.settings = settings;
		this.userdataPath = userdataPath;
		this.entries = new Map();
		this.queue = Promise.resolve();
		this.writes = 0;
		this.largestWriteBytes = 0;
	}

	async initialize()
	{
		let directoryId = this.settings.get(DIRECTORY_SETTING);
		if (directoryId !== null && directoryId !== undefined && !DIRECTORY_PATTERN.test(directoryId))
		{
			throw new Error('Invalid map tile cache directory identifier');
		}
		if (!directoryId) directoryId = randomUUID();
		this.directory = path.join(this.userdataPath, `map-tiles-${directoryId}`);
		await fs.mkdir(this.directory, { recursive: true });

		let index;
		try
		{
			index = JSON.parse(await fs.readFile(path.join(this.directory, 'index.json'), 'utf8'));
		}
		catch (err)
		{
			if (err.code !== 'ENOENT') throw err;
			index = [];
		}
		if (!Array.isArray(index) || index.length > MAX_TILES
			|| index.some((entry) => !entry || typeof entry.key !== 'string'
				|| !TILE_FILE_PATTERN.test(entry.file) || !Number.isFinite(entry.expires)
				|| !Number.isFinite(entry.bytes) || entry.bytes < 0))
		{
			throw new Error('Invalid map tile cache index');
		}
		this.entries = new Map(index.map((entry) => [entry.key, entry]));
		if (this.settings.get(DIRECTORY_SETTING) !== directoryId)
		{
			this.settings.set(DIRECTORY_SETTING, directoryId);
		}

		const legacy = this.settings.get('mapTileCache');
		if (Array.isArray(legacy))
		{
			for (const entry of legacy)
			{
				if (entry && typeof entry.key === 'string' && typeof entry.buffer === 'string'
					&& Number.isFinite(entry.expires) && !this.entries.has(entry.key))
				{
					await this._write(entry.key, { ...entry, buffer: Buffer.from(entry.buffer, 'base64') });
				}
			}
			// Each migrated tile and index is already on disk before removing the old setting.
			this.settings.unset('mapTileCache');
		}

		const retained = new Set([...this.entries.values()].map((entry) => entry.file));
		for (const file of await fs.readdir(this.directory))
		{
			if ((TILE_FILE_PATTERN.test(file) && !retained.has(file)) || file === 'index.json.tmp')
			{
				await this._removeFile(file);
			}
		}
	}

	async read(key)
	{
		const entry = this.entries.get(key);
		if (!entry) return null;
		try
		{
			return { ...entry, buffer: await fs.readFile(path.join(this.directory, entry.file)) };
		}
		catch (err)
		{
			if (err.code !== 'ENOENT') throw err;
			return null;
		}
	}

	write(key, entry)
	{
		return this._enqueue(() => this._write(key, entry));
	}

	async _write(key, entry)
	{
		const file = `${randomUUID()}.png`;
		await fs.writeFile(path.join(this.directory, file), entry.buffer, { flag: 'wx' });
		const next = new Map(this.entries);
		const removed = [];
		if (next.has(key)) removed.push(next.get(key).file);
		next.delete(key);
		next.set(key, {
			key,
			file,
			expires: entry.expires,
			etag: typeof entry.etag === 'string' ? entry.etag : null,
			lastModified: typeof entry.lastModified === 'string' ? entry.lastModified : null,
			bytes: entry.buffer.length,
		});
		while (next.size > MAX_TILES)
		{
			const oldest = next.keys().next().value;
			removed.push(next.get(oldest).file);
			next.delete(oldest);
		}
		try
		{
			await this._saveIndex(next);
		}
		catch (err)
		{
			await this._removeFile(file);
			throw err;
		}
		this.entries = next;
		this.writes++;
		this.largestWriteBytes = Math.max(this.largestWriteBytes, entry.buffer.length);
		for (const oldFile of removed) await this._removeFile(oldFile);
	}

	async _saveIndex(entries)
	{
		const temporary = path.join(this.directory, 'index.json.tmp');
		await fs.writeFile(temporary, JSON.stringify([...entries.values()]));
		await fs.rename(temporary, path.join(this.directory, 'index.json'));
	}

	async _removeFile(file)
	{
		try
		{
			await fs.unlink(path.join(this.directory, file));
		}
		catch (err)
		{
			if (err.code !== 'ENOENT') throw err;
		}
	}

	clear()
	{
		return this._enqueue(async () =>
		{
			const previous = this.entries;
			await this._saveIndex(new Map());
			this.entries = new Map();
			for (const entry of previous.values()) await this._removeFile(entry.file);
			return previous.size;
		});
	}

	_enqueue(operation)
	{
		const result = this.queue.then(operation);
		this.queue = result.then(() => undefined, () => undefined);
		return result;
	}

	getStats()
	{
		return {
			cacheBackend: 'userdata',
			cacheSize: this.entries.size,
			diskCacheBytes: [...this.entries.values()].reduce((total, entry) => total + entry.bytes, 0),
			persistedTileWrites: this.writes,
			largestTileWriteBytes: this.largestWriteBytes,
		};
	}

}

module.exports = TileCache;
