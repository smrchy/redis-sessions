import { randomInt } from "node:crypto";
import { EventEmitter } from "node:events";
import { LRUCache } from "lru-cache";
import type { RedisClientOptions } from "redis";
import { createClient } from "redis";

// Returns a copy of `obj` without the given keys. Keys are used literally, never as paths.
function omitKeys<T extends object>(obj: T, keys: string[]): Partial<T> {
	const result: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(obj)) {
		if (!keys.includes(key)) {
			result[key] = value;
		}
	}
	return result as Partial<T>;
}

// Same result as lodash `isObject`: true for objects, arrays and functions.
function isObjectLike(value: unknown): value is object {
	return value !== null && (typeof value === "object" || typeof value === "function");
}

// Splits at the first ":" only. `app` and `token` never contain ":", but an `id` can.
function splitAtFirstColon(value: string): [string, string] {
	const index = value.indexOf(":");
	if (index === -1) {
		return [value, ""];
	}
	return [value.slice(0, index), value.slice(index + 1)];
}

// Builds the node-redis client options.
// `options.url` wins. Else the order is: `host`/`port` option, then `options.socket.host`/`port`, then the defaults.
// The options object of the caller is not changed.
function clientOptions(redisSessionsOptions: RedisSessionsOptions): RedisClientOptions {
	const options = redisSessionsOptions.options ?? {};
	if (options.url) {
		return options;
	}
	const socket = (options.socket ?? {}) as { host?: string; port?: number };
	return {
		...options,
		socket: {
			...options.socket,
			port: redisSessionsOptions.port ?? socket.port ?? 6379,
			host: redisSessionsOptions.host ?? socket.host ?? "127.0.0.1",
		},
	} as RedisClientOptions;
}

type RedisClient = ReturnType<typeof createClient>;

// Closes a client. A client that is not connected (Redis can not be reached) is destroyed, because `close()` would never end.
async function closeClient(client: RedisClient): Promise<void> {
	if (client.isReady) {
		await client.close();
	} else if (client.isOpen) {
		client.destroy();
	}
}

export type RedisSessionsOptions = {
	port?: number;
	host?: string;
	// node-redis client options
	options?: RedisClientOptions;
	namespace?: string;
	wipe?: number;
	cachetime?: number;
	cachemax?: number;
};

type EvaluatedOption = {
	app: string;
	token?: string;
	id?: string;
	ip?: string;
	ttl?: number;
	no_resave?: boolean;
	d?: Record<string, string | number | boolean | null>;
	deltaTime?: number;
};

type OptionalPropertyOf<T extends object> = Exclude<
	{
		[K in keyof T]: T extends Record<K, T[K]> ? never : K;
	}[keyof T],
	undefined
>;

type SetData<T extends Record<string, string | boolean | number>> = {
	[k in keyof T]?: k extends OptionalPropertyOf<T> ? T[k] | null : T[k];
};

export type Session<T extends Record<string, string | boolean | number> = Record<string, string | boolean | number>> = {
	id: string;
	r: number;
	w: number;
	ttl: number;
	idle: number;
	ip: string;
	d?: T;
	no_resave?: boolean;
};

export type RedisSessionsErrorCode = "missingParameter" | "invalidFormat" | "invalidValue";

/** Validation error. `name` and `code` are the error code, `message` is the text for humans. */
export class RedisSessionsError extends Error {
	public readonly code: RedisSessionsErrorCode;

	constructor(code: RedisSessionsErrorCode, message: string) {
		super(message);
		// Same `name` as the plain `Error` of 4.0.0. The stack header is then also the same: "<code>: <message>".
		this.name = code;
		this.code = code;
	}
}

// Number of sessions that the wiper deletes at the same time.
const WIPE_BATCH_SIZE = 100;

/** RedisSessions

 To create a new instance use:

	import RedisSessions from "redis-sessions"         // or: const RedisSessions = require("redis-sessions")
	rs = new RedisSessions()
	rs.on("error", (err) => { ... })                  // optional: Redis connection errors

	Parameters:

	`port`: *optional* Default: `6379`. The Redis port.
	`host`, *optional* Default: `127.0.0.1`. The Redis host.
	`options`, *optional* Default: `{}`. Additional options. See https://github.com/redis/node-redis/blob/master/docs/client-configuration.md
	`namespace`: *optional* Default: `rs`. The namespace prefix for all Redis keys used by this module.
	`wipe`: *optional* Default: `600`. The interval in second after which the timed out sessions are wiped. No value less than 10 allowed.
	`cachetime` (Number) *optional* Default: `0`. Number of seconds to cache sessions in memory.
	`cachemax` (Number) *optional* Default: `5000`. Maximum number of sessions stored in the cache.

 Events:

	`error`: Errors of the Redis clients and of the wiper. The clients connect again automatically.
	If no listener is attached, the errors are ignored (they do not stop the process).
*/
/**
 *
 *
 * @class RedisSessions
 *
 * @template SessionData
 *
 * @param port
 */
class RedisSessions<SessionData extends Record<string, string | boolean | number>> extends EventEmitter {
	// redis name space
	private redisns: string;
	// to check if the cache is enabled
	private isCache = false;
	// cache time in seconds
	private cachetime = 0;
	// redis client
	private redis: RedisClient;
	// lru cache to store sessions
	private sessionCache: LRUCache<string, Session<SessionData>> | null = null;
	// Redis reads that can write to the cache, per cache key. `stale` is set when an invalidation message comes during the read.
	private pendingReads = new Map<string, { count: number; stale: boolean }>();
	// deletes sessions from redis based on ttl
	private wiperInterval: ReturnType<typeof setInterval> | null = null;
	// true while a wipe runs, so that two wipes never run at the same time
	private wiping = false;
	// redissub is used to wipe cache on set/kill
	private redissub: RedisClient | null = null;
	// handles async work of connecting redissub and subscribing to channel
	private subscribed = false;
	private toSubscribe: Promise<boolean> = Promise.resolve(true);
	// handles async work of connecting to redis
	private connected = false;
	private toConnect: Promise<boolean>;
	// resolves at the first error of the main client before it is connected (Redis can not be reached)
	private connectFailed: Promise<void>;
	private resolveConnectFailed: () => void = () => {};
	// rejects when `quit()` is called. Calls that still wait for a connection then stop with an error.
	private closedSignal: Promise<never>;
	private rejectClosed: (err: Error) => void = () => {};

	constructor(options?: RedisSessionsOptions) {
		super();
		const redisSessionsOptions = options || {};
		this.redisns = redisSessionsOptions.namespace ?? "rs";
		this.redisns += ":";

		this.connectFailed = new Promise<void>((resolve) => {
			this.resolveConnectFailed = resolve;
		});
		this.closedSignal = new Promise<never>((_resolve, reject) => {
			this.rejectClosed = reject;
		});
		// Nobody must handle this rejection. Only waiting calls see it.
		this.closedSignal.catch(() => {});

		this.redis = createClient(clientOptions(redisSessionsOptions));
		// node-redis stops the process on an `error` event without listener. The client connects again by itself.
		this.redis.on("error", (err: Error) => {
			this.resolveConnectFailed();
			this._emitError(err);
		});

		// to handle async connect of client
		this.toConnect = this.connect();
		// A rejected connect must not be an unhandled rejection. The next call gets the error.
		this.toConnect.catch(() => {});

		if (redisSessionsOptions.cachetime && redisSessionsOptions.cachetime > 0) {
			this.cachetime = redisSessionsOptions.cachetime;
			// Setup lru-cache
			this.sessionCache = new LRUCache<string, Session<SessionData>>({
				max: redisSessionsOptions.cachemax ? (redisSessionsOptions.cachemax > 0 ? redisSessionsOptions.cachemax : 5000) : 5000,
				ttl: redisSessionsOptions.cachetime * 1000,
				updateAgeOnGet: false,
				ttlAutopurge: false,
			});
			// Setup the Redis subscriber to listen for changes
			this.redissub = createClient(clientOptions(redisSessionsOptions));
			this.redissub.on("error", (err: Error) => {
				this._emitError(err);
			});
			this.isCache = true;
			// Setup the subscriber
			this.toSubscribe = this.subscribe();
			this.toSubscribe.catch(() => {});
		}

		if (redisSessionsOptions.wipe !== 0) {
			let wipe = redisSessionsOptions.wipe || 600;
			if (wipe < 10) {
				wipe = 10;
			}
			this.wiperInterval = setInterval(() => {
				this._wipe().catch((err: Error) => {
					this._emitError(err);
				});
			}, wipe * 1000);
			// The timer alone does not keep the process alive. The Redis connection does that while it is open.
			this.wiperInterval.unref();
		}
	}

	/* Activity

	Get the number of active unique users (not sessions!) within the last *n* seconds

	**Parameters:**

	* `app` must be [a-zA-Z0-9_-] and 3-20 chars long
	* `deltaTime` Delta time. Amount of seconds to check (e.g. 600 for the last 10 min.)
	*/
	public async activity(options: { app: string; deltaTime: number }): Promise<{ activity: number }> {
		await this.ready();
		this._validate(options, ["app", "deltaTime"]);
		const count = await this.redis.zCount(`${this.redisns}${options.app}:_users`, this._now() - options.deltaTime, "+inf");
		return { activity: count };
	}

	/* Create

	Creates a session for an app and id.

	**Parameters:**

	An object with the following keys:

	* `app` must be [a-zA-Z0-9_-] and 3-20 chars long
	* `id` must be 1 or more chars long. No line breaks.
	* `ip` must be 1-39 chars long
	* `ttl` *optional* Default: 7200. Positive integer >= 10

	* `d` *optional* Default: undefined. Object containing additional information. Only string, number, boolean or null values
	* `no_resave` *optional* Default: false. Boolean if true ttl will not refresh

	**Example:**

		await create({
			app: "forum",
			id: "user1234",
			ip: "156.78.90.12",
			ttl: 3600
		})

	Returns the token when successful.
	*/
	public async create(options: { app: string; id: string; ip: string; ttl?: number; d?: SessionData; no_resave?: boolean }): Promise<{ token: string }> {
		await this.ready();
		// `d` is optional. It is only validated when it is given. The options object of the caller is not changed.
		const d = options.d;
		this._validate(options, d ? ["app", "id", "ip", "ttl", "d", "no_resave"] : ["app", "id", "ip", "ttl", "no_resave"]);
		const token = this._createToken();
		// Prepopulate the multi statement
		const mc = this._createMultiStatement(options.app, token, options.id, options.ttl ?? 7200, false);
		mc.sAdd(`${this.redisns}${options.app}:us:${options.id}`, token);
		// Create the default session hash
		const thesession: Record<string, string | number> = {
			id: options.id,
			r: 1,
			w: 1,
			ip: options.ip,
			la: this._now(),
			ttl: options.ttl ?? 7200,
		};
		if (d) {
			// Remove null values
			const nullkeys = [];
			for (const e of Object.keys(d)) {
				if (d[e] === null) {
					nullkeys.push(e);
				}
			}
			const cleaned = omitKeys(d, nullkeys);
			if (Object.keys(cleaned).length > 0) {
				thesession.d = JSON.stringify(cleaned);
			}
		}
		// Check for `no_resave` #36
		if (options.no_resave) {
			thesession.no_resave = 1;
		}
		mc.hSet(`${this.redisns}${options.app}:${token}`, thesession);
		// Run the redis statement
		const resp = await mc.exec();
		// Returns the number of new fields in the hash
		if (typeof resp[4] !== "number" || resp[4] < 4) {
			throw new Error("Unknown Error");
		}
		return { token: token };
	}

	/* Get

	Get a session for an app and token.

	**Parameters:**

	An object with the following keys:

	* `app` must be [a-zA-Z0-9_-] and 3-20 chars long
	* `token` must be [a-zA-Z0-9] and 64 chars long

	important : When not supplying a d property in create and only partially setting it via the set function,
	be aware that get can return a Session with a defined d property that is missing properties from the type
	*/
	public async get(options: {
		app: string;
		token: string;
		/** @deprecated Internal flag. Skips the stats update and the cache write. */
		_noupdate?: boolean;
		/** @deprecated Internal flag. Skips the cache read. */
		_nocache?: boolean;
	}): Promise<Session<SessionData> | null> {
		return this._get(options);
	}

	/* Kill

	Kill a session for an app and token.

	**Parameters:**

	An object with the following keys:

	* `app` must be [a-zA-Z0-9_-] and 3-20 chars long
	* `token` must be [a-zA-Z0-9] and 64 chars long
	*/
	public async kill(options: { app: string; token: string }): Promise<{ kill: number }> {
		await this.ready();
		this._validate(options, ["app", "token"]);
		// No stats update: the session is deleted next.
		const resp = await this._get({ app: options.app, token: options.token, _noupdate: true });
		if (!resp) {
			return { kill: 0 };
		}
		const killOptions = {
			id: resp.id,
			app: options.app,
			token: options.token,
		};
		return await this._kill(killOptions);
	}

	/* Killall

	Kill all sessions of a single app

	Parameters:

	* `app` must be [a-zA-Z0-9_-] and 3-20 chars long
	*/
	public async killall(options: { app: string }): Promise<{ kill: number }> {
		await this.ready();
		this._validate(options, ["app"]);
		// First we need to get all sessions of the app
		const appsessionkey = `${this.redisns}${options.app}:_sessions`;
		const appuserkey = `${this.redisns}${options.app}:_users`;
		const resp = await this.redis.zRange(appsessionkey, 0, -1);
		if (resp.length === 0) {
			return { kill: 0 };
		}
		const globalkeys = [];
		const tokenkeys = [];
		let userkeys = [];
		for (const e of resp) {
			// Member format: `{token}:{id}`. The id can contain ":".
			const [token, id] = splitAtFirstColon(e);
			globalkeys.push(`${options.app}:${e}`);
			tokenkeys.push(`${this.redisns}${options.app}:${token}`);
			userkeys.push(id);
		}
		userkeys = [...new Set(userkeys)];
		const ussets: string[] = [];
		for (const e of userkeys) {
			ussets.push(`${this.redisns}${options.app}:us:${e}`);
		}
		const mc = this.redis.multi();
		mc.zRem(appsessionkey, resp);
		mc.zRem(appuserkey, userkeys);
		mc.zRem(`${this.redisns}SESSIONS`, globalkeys);
		mc.del(ussets);
		mc.del(tokenkeys);

		if (this.isCache) {
			await this.subscriberReady();
			for (const e of resp) {
				mc.publish(`${this.redisns}cache`, `${options.app}:${splitAtFirstColon(e)[0]}`);
			}
		}
		const response = await mc.exec();
		return { kill: Number(response[0]) };
	}

	/* Kill all Sessions of Id

	Kill all sessions of a single id within an app

	Parameters:

	* `app` must be [a-zA-Z0-9_-] and 3-20 chars long
	* `id` must be 1 or more chars long. No line breaks.
	*/
	public async killsoid(options: { app: string; id: string }): Promise<{ kill: number }> {
		await this.ready();
		this._validate(options, ["app", "id"]);
		const resp = await this.redis.sMembers(`${this.redisns}${options.app}:us:${options.id}`);
		if (resp.length === 0) {
			return { kill: 0 };
		}
		const mc = this.redis.multi();
		if (this.isCache) {
			await this.subscriberReady();
		}
		// Index of each DEL command in the reply of the multi statement
		const delIndexes: number[] = [];
		let index = 0;
		// Grab all sessions we need to get
		for (const token of resp) {
			// Add the multi commands
			mc.zRem(`${this.redisns}${options.app}:_sessions`, `${token}:${options.id}`);
			mc.sRem(`${this.redisns}${options.app}:us:${options.id}`, token);
			mc.zRem(`${this.redisns}SESSIONS`, `${options.app}:${token}:${options.id}`);
			mc.del(`${this.redisns}${options.app}:${token}`);
			delIndexes.push(index + 3);
			index += 4;
			if (this.isCache) {
				mc.publish(`${this.redisns}cache`, `${options.app}:${token}`);
				index += 1;
			}
		}
		mc.exists(`${this.redisns}${options.app}:us:${options.id}`);

		const response = await mc.exec();
		// get the amount of deleted sessions
		let total = 0;
		for (const delIndex of delIndexes) {
			const e = response[delIndex];
			if (typeof e === "number") {
				total += e;
			} else {
				throw new TypeError("Critical Error in killsoid");
			}
		}

		// NOW. If the last reply of the multi statement is 0 then this was the last session.
		// We need to remove the ZSET for this user also:
		if (Number(response.at(-1)) === 0) {
			await this.redis.zRem(`${this.redisns}${options.app}:_users`, options.id);
		}
		return { kill: total };
	}

	// Ping
	//
	// Ping the Redis server
	public async ping(): Promise<string> {
		await this.ready();
		return await this.redis.ping();
	}

	// Quit
	//
	// Quit the Redis connections, stop the wiper and clear the cache.
	// This is needed if Redis-Session is used with AWS Lambda.
	public async quit(): Promise<void> {
		if (this.wiperInterval !== null) {
			clearInterval(this.wiperInterval);
			this.wiperInterval = null;
		}
		// Wait for the first connection, as before. Do not wait when Redis can not be reached, because that would never end.
		if (!this.connected) {
			await Promise.race([this.toConnect.catch(() => false), this.connectFailed]);
		}
		this.rejectClosed(new Error("The client is closed"));
		this.sessionCache?.clear();
		// `close()` waits for pending commands. It replaces `quit()`, which is deprecated since node-redis 5.
		await Promise.all([closeClient(this.redis), this.redissub ? closeClient(this.redissub) : Promise.resolve()]);
	}

	/* Set

	 Set/Update/Delete custom data for a single session.
	 All custom data is stored in the `d` object which is a simple hash object structure.

	 `d` might contain **one or more** keys with the following types: `string`, `number`, `boolean`, `null`.
	 Keys with all values except `null` will be stored. If a key contains `null` the key will be removed.

	 Note: If `d` already contains keys that are not supplied in the set request then these keys will be untouched.

	 **Parameters:**

	 An object with the following keys:

	 * `app` must be [a-zA-Z0-9_-] and 3-20 chars long
	 * `token` must be [a-zA-Z0-9] and 64 chars long
	 * `d` must be an object with keys whose values only consist of strings, numbers, boolean and null.
	 * `no_resave` *optional* Default: false. Boolean if true ttl will not refresh
	*/

	public async set(options: { app: string; token: string; d: SetData<SessionData>; no_resave?: boolean }): Promise<Session<SessionData> | null> {
		await this.ready();
		this._validate(
			options as {
				app: string;
				token: string;
				d: Record<string, string | boolean | number | null>;
				no_resave?: boolean;
			},
			["app", "token", "d", "no_resave"],
		);

		// Get the session
		const now = this._now();
		const resp = await this._get({ app: options.app, token: options.token, _noupdate: true, _nocache: true }, now);
		if (!resp) {
			return null;
		}
		// Cleanup `d`
		const nullkeys: string[] = [];
		for (const e of Object.keys(options.d)) {
			if (options.d[e] === null) {
				nullkeys.push(e);
			}
		}
		// OK ready to set some data
		if (resp.d) {
			resp.d = { ...omitKeys(resp.d, nullkeys), ...omitKeys(options.d, nullkeys) } as unknown as SessionData;
		} else {
			resp.d = omitKeys(options.d, nullkeys) as unknown as SessionData;
		}
		// We now have a cleaned version of resp.d ready to save back to Redis.
		// If resp.d contains no keys we want to delete the `d` key within the hash though.
		const thekey = `${this.redisns}${options.app}:${options.token}`;
		const mc = this._createMultiStatement(options.app, options.token, resp.id, resp.ttl, resp.no_resave, now);
		// The HINCRBY reply comes after the commands of `_createMultiStatement`
		const wIndex = this._multiStatementLength(resp.no_resave);
		mc.hIncrBy(thekey, "w", 1);
		// Only update the `la` (last access) value if more than 1 second idle
		if (resp.idle > 1) {
			mc.hSet(thekey, "la", now);
		}
		if (Object.keys(resp.d).length > 0) {
			mc.hSet(thekey, "d", JSON.stringify(resp.d));
		} else {
			mc.hDel(thekey, "d");
			// `resp` is a new object from `_prepareSession` (no cache with `_noupdate`), so a delete is safe here.
			delete resp.d;
		}

		if (this.isCache) {
			await this.subscriberReady();
			mc.publish(`${this.redisns}cache`, `${options.app}:${options.token}`);
		}
		const reply = await mc.exec();
		const w = reply[wIndex];
		if (typeof w === "number") {
			resp.w = w;
		} else {
			throw new TypeError("Critical Error Set Option");
		}
		return resp;
	}

	/* Session of App

	 Returns all sessions of a single app that were active within the last *n* seconds
	 Note: This might return a lot of data depending on `deltaTime`. Use with care.

	 **Parameters:**

	 * `app` must be [a-zA-Z0-9_-] and 3-20 chars long
	 * `deltaTime` Delta time. Amount of seconds to check (e.g. 600 for the last 10 min.)
	*/

	public async soapp(options: { app: string; deltaTime: number }): Promise<{ sessions: Session<SessionData>[] }> {
		await this.ready();
		this._validate(options, ["app", "deltaTime"]);

		// https://redis.io/commands/zrevrangebyscore/
		const resp = await this.redis.zRange(`${this.redisns}${options.app}:_sessions`, "+inf", this._now() - options.deltaTime, {
			BY: "SCORE",
			REV: true,
		});

		const result: string[] = [];
		for (const e of resp) {
			result.push(splitAtFirstColon(e)[0]);
		}

		return this._returnSessions(options, result);
	}

	/* Sessions of ID (soid)

	 Returns all sessions of a single id

	 **Parameters:**

	 An object with the following keys:

	 * `app` must be [a-zA-Z0-9_-] and 3-20 chars long
	 * `id` must be 1 or more chars long. No line breaks.
	*/

	public async soid(options: { app: string; id: string }): Promise<{ sessions: Session<SessionData>[] }> {
		await this.ready();
		this._validate(options, ["app", "id"]);

		const resp = await this.redis.sMembers(`${this.redisns}${options.app}:us:${options.id}`);
		return await this._returnSessions(options, resp);
	}

	// Helpers

	// to handle async work of constructor
	private async connect() {
		await this.redis.connect();
		return true;
	}

	// Waits for the first connection of the main client
	private async ready(): Promise<void> {
		if (!this.connected) {
			await Promise.race([this.toConnect, this.closedSignal]);
			this.connected = true;
		}
	}

	// Waits until the subscriber listens. Cache invalidation messages must not get lost.
	private async subscriberReady(): Promise<void> {
		if (!this.subscribed) {
			await Promise.race([this.toSubscribe, this.closedSignal]);
			this.subscribed = true;
		}
	}

	// Gives an error to the `error` listeners. Without a listener the error is ignored.
	private _emitError(err: Error): void {
		if (this.listenerCount("error") > 0) {
			this.emit("error", err);
		}
	}

	/* Get (internal)

	`_noupdate`: no stats update and no cache write (used by kill and set).
	`_nocache`: no cache read (used by set).
	`now`: the time to use for the idle calculation and the writes.
	*/
	private async _get(
		options: { app: string; token: string; _noupdate?: boolean; _nocache?: boolean },
		now: number = this._now(),
	): Promise<Session<SessionData> | null> {
		await this.ready();
		this._validate(options, ["app", "token"]);
		const cachekey = `${options.app}:${options.token}`;
		if (this.isCache && !options._nocache && this.sessionCache) {
			// Try to find the session in cache
			const cache = this.sessionCache.get(cachekey);
			if (cache) {
				// A copy: a change by the caller must not change the cache.
				return structuredClone(cache);
			}
		}
		const thekey = `${this.redisns}${cachekey}`;

		// Only a read with stats update writes to the cache. Register it, so that an invalidation during the read is seen.
		const pending = this.isCache && !options._noupdate ? this._beginRead(cachekey) : null;
		let resp: (string | null)[];
		try {
			resp = await this.redis.hmGet(thekey, ["id", "r", "w", "ttl", "d", "la", "ip", "no_resave"]);
		} finally {
			if (pending) {
				this._endRead(cachekey, pending);
			}
		}
		const o = this._prepareSession(resp, now);
		if (o === null) {
			return null;
		}
		// Secret switch to disable updating the stats - we don't need this when we kill a session
		if (options._noupdate) {
			return o;
		}
		// Do not cache data that was read before a `set()` or `kill*()` of this session (invalidation during the read).
		if (this.isCache && this.sessionCache && !pending?.stale) {
			// A cache hit does not extend the session in Redis. Keep the entry for max. half of the remaining session time,
			// so that an active session is extended in Redis before it expires.
			const cacheTtl = Math.min(this.cachetime * 1000, o.ttl * 500);
			if (cacheTtl >= 1) {
				this.sessionCache.set(cachekey, structuredClone(o), { ttl: cacheTtl });
			}
		}
		// Update the counters
		const mc = this._createMultiStatement(options.app, options.token, o.id, o.ttl, o.no_resave, now);
		mc.hIncrBy(thekey, "r", 1);
		if (o.idle > 1) {
			mc.hSet(thekey, "la", now);
		}

		await mc.exec();
		return o;
	}

	/* Helper to _kill a single session

	Used by @kill and @wipe

	Needs options.app, options.token and options.id
	*/
	private async _kill(options: { app: string; token: string; id: string }): Promise<{ kill: number }> {
		const mc = this.redis.multi();
		mc.zRem(`${this.redisns}${options.app}:_sessions`, `${options.token}:${options.id}`);
		mc.sRem(`${this.redisns}${options.app}:us:${options.id}`, `${options.token}`);
		mc.zRem(`${this.redisns}SESSIONS`, `${options.app}:${options.token}:${options.id}`);
		mc.del(`${this.redisns}${options.app}:${options.token}`);
		mc.exists(`${this.redisns}${options.app}:us:${options.id}`);
		if (this.isCache) {
			await this.subscriberReady();
			mc.publish(`${this.redisns}cache`, `${options.app}:${options.token}`);
		}
		const resp = await mc.exec();
		if (Number(resp[4]) === 0) {
			await this.redis.zRem(`${this.redisns}${options.app}:_users`, `${options.id}`);
		}
		return { kill: Number(resp[3]) };
	}

	// Registers a Redis read for a cache key
	private _beginRead(cachekey: string): { count: number; stale: boolean } {
		let pending = this.pendingReads.get(cachekey);
		if (!pending) {
			pending = { count: 0, stale: false };
			this.pendingReads.set(cachekey, pending);
		}
		pending.count++;
		return pending;
	}

	// Unregisters a Redis read. The caller keeps its reference to read `stale`.
	private _endRead(cachekey: string, pending: { count: number; stale: boolean }): void {
		pending.count--;
		if (pending.count === 0 && this.pendingReads.get(cachekey) === pending) {
			this.pendingReads.delete(cachekey);
		}
	}

	// Number of commands that `_createMultiStatement` adds
	private _multiStatementLength(no_resave?: boolean): number {
		return no_resave ? 4 : 3;
	}

	private _createMultiStatement = (app: string, token: string, id: string, ttl: number, no_resave?: boolean, now: number = this._now()) => {
		const multi = this.redis.multi();
		multi.zAdd(`${this.redisns}${app}:_sessions`, { score: now, value: `${token}:${id}` });
		multi.zAdd(`${this.redisns}${app}:_users`, { score: now, value: id });
		multi.zAdd(`${this.redisns}SESSIONS`, { score: now + ttl, value: `${app}:${token}:${id}` });
		if (no_resave) {
			// `ttl` is the remaining time at `now`. Write `la` with it, so that the expiry time (la + ttl) stays the same.
			multi.hSet(`${this.redisns}${app}:${token}`, { ttl, la: now });
		}
		return multi;
	};

	private _createToken = () => {
		// The current time in ms (base 36) goes to the very end, separated by a Z
		const time = Date.now().toString(36);
		// The token always has 64 chars: 55 random chars until 2059, then 54 (the time part gets 9 chars)
		const randomLength = 64 - 1 - time.length;
		let t = "";
		// Note we don't use Z as a valid character here
		const possible = "ABCDEFGHIJKLMNOPQRSTUVWXYabcdefghijklmnopqrstuvwxyz0123456789";
		for (let i = 0; i < randomLength; i++) {
			// Cryptographically secure and without modulo bias
			t += possible.charAt(randomInt(possible.length));
		}
		return `${t}Z${time}`;
	};

	// returns a new error with a message for humans
	private _handleError(err: RedisSessionsErrorCode, data: { item: string } | { msg: string }): RedisSessionsError {
		if ("msg" in data) {
			return new RedisSessionsError(err, data.msg);
		}
		if (err === "missingParameter") {
			return new RedisSessionsError(err, `No ${data.item} supplied`);
		}
		return new RedisSessionsError(err, `Invalid ${data.item} format`);
	}

	// returns current timestamp in seconds
	private _now() {
		return Math.floor(Date.now() / 1000);
	}

	// takes redis response and builds the corresponding session object
	private _prepareSession(session: (string | null)[], now: number = this._now()) {
		if (session[0] === null) {
			return null;
		}
		// Create the return object
		const o: Session<SessionData> = {
			id: session[0].toString(),
			r: Number(session[1]),
			w: Number(session[2]),
			ttl: Number(session[3]),
			idle: now - Number(session[5]),
			ip: `${session[6]}`,
		};
		// Oh wait. If o.ttl < o.idle we need to bail out.
		if (o.ttl < o.idle) {
			// We return an empty session object
			return null;
		}
		// Support for `no_resave` #36
		if (session[7] === "1") {
			o.no_resave = true;
			o.ttl = o.ttl - o.idle;
		}
		// Parse the content of `d`
		if (session[4]) {
			o.d = JSON.parse(session[4]);
		}
		return o;
	}

	private async _returnSessions(options: { app: string }, sessions: string[]): Promise<{ sessions: Session<SessionData>[] }> {
		if (sessions.length === 0) {
			return { sessions: [] };
		}
		const mc = this.redis.multi();
		for (const e of sessions) {
			mc.hmGet(`${this.redisns}${options.app}:${e}`, ["id", "r", "w", "ttl", "d", "la", "ip", "no_resave"]);
		}
		const resp = await mc.exec();
		const o = [];
		for (const e of resp) {
			if (Array.isArray(e)) {
				const result: (string | null)[] = [];
				for (const reply of e) {
					if (typeof reply === "string" || typeof reply === "number") {
						result.push(reply.toString());
					} else if (reply === null) {
						result.push(reply);
					} else {
						throw new Error("Critical Error in return Session");
					}
				}
				const session = this._prepareSession(result);
				if (session) {
					o.push(session);
				}
			} else {
				throw new TypeError("Critical Error in return Session2");
			}
		}
		return { sessions: o };
	}

	// handle redissub from constructor because of async
	private async subscribe() {
		if (this.redissub) {
			await this.redissub.connect();
			await this.redissub.subscribe(`${this.redisns}cache`, (message, _channel) => {
				// A read of this session that is still running must not write its old data to the cache
				const pending = this.pendingReads.get(message);
				if (pending) {
					pending.stale = true;
				}
				if (this.sessionCache) {
					this.sessionCache.delete(message);
				}
				return;
			});
		}
		return true;
	}

	// Validation regex used by _validate
	private VALID = {
		app: /^([\w-]){3,20}$/,
		// Same accepted values as the old regex `/^(.*?){1,128}$/`: 1 or more chars, no line breaks.
		// The old regex did not limit the length and had exponential run time (ReDoS). This one is linear.
		id: /^.+$/,
		ip: /^.{1,39}$/,
		token: /^([\dA-Za-z]){64}$/,
	};

	// throws a RedisSessionsError if the user input does not follow the rules
	private _validate(o: EvaluatedOption, items: string[]) {
		for (const item of items) {
			switch (item) {
				case "app":
				case "id":
				case "ip":
				case "token": {
					const value = o[item];
					if (!value) {
						throw this._handleError("missingParameter", { item: item });
					}
					if (!this.VALID[item].test(value)) {
						throw this._handleError("invalidFormat", { item: item });
					}
					break;
				}
				case "ttl": {
					const ttl = Number.parseInt(o.ttl ? `${o.ttl}` : "7200", 10);
					if (Number.isNaN(ttl) || ttl < 10) {
						throw this._handleError("invalidValue", { msg: "ttl must be a positive integer >= 10" });
					}
					break;
				}
				case "no_resave": {
					break;
				}
				case "deltaTime": {
					const dt = Number.parseInt(`${o[item]}`, 10);
					if (Number.isNaN(dt) || dt < 10) {
						throw this._handleError("invalidValue", { msg: "deltaTime must be a positive integer >= 10" });
					}
					break;
				}
				case "d": {
					const d = o.d;
					if (!d) {
						throw this._handleError("missingParameter", { item: item });
					}
					if (!isObjectLike(d) || Array.isArray(d)) {
						throw this._handleError("invalidValue", { msg: "d must be an object" });
					}
					const keys = Object.keys(d);
					if (keys.length === 0) {
						throw this._handleError("invalidValue", { msg: "d must containt at least one key." });
					}
					// Check if every key is either a boolean, string or a number
					for (const e of keys) {
						const value: unknown = d[e];
						if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean" && value !== null) {
							throw this._handleError("invalidValue", {
								msg: `d.${e} has a forbidden type. Only strings, numbers, boolean and null are allowed.`,
							});
						}
					}
					break;
				}
				default: {
					break;
				}
			}
		}
	}

	// Wipe old sessions
	//
	// Called by internal housekeeping every `options.wipe` seconds
	private _wipe = async (): Promise<void> => {
		// A slow wipe must not overlap with the next one
		if (this.wiping) {
			return;
		}
		this.wiping = true;
		try {
			await this.ready();
			const resp = await this.redis.zRangeByScore(`${this.redisns}SESSIONS`, "-inf", this._now());
			for (let i = 0; i < resp.length; i += WIPE_BATCH_SIZE) {
				const batch = resp.slice(i, i + WIPE_BATCH_SIZE).map((element) => {
					// Member format: `{app}:{token}:{id}`. The id can contain ":".
					const [app, rest] = splitAtFirstColon(element);
					const [token, id] = splitAtFirstColon(rest);
					return this._kill({ app, token, id });
				});
				await Promise.all(batch);
			}
		} finally {
			this.wiping = false;
		}
	};
}

export default RedisSessions;

// CommonJS interop: `require("redis-sessions")` gives the class.
// `require("redis-sessions").default` and `import RedisSessions from "redis-sessions"` keep working.
// The named export `RedisSessionsError` is a property of the class for the same reason.
module.exports = RedisSessions;
Object.defineProperty(RedisSessions, "default", { value: RedisSessions });
Object.defineProperty(RedisSessions, "RedisSessionsError", { value: RedisSessionsError });
Object.defineProperty(RedisSessions, "__esModule", { value: true });
