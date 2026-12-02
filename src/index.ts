import { EventEmitter } from "node:events";
import { SessionCache } from "./cache";
import type { RedisClient } from "./client";
import { closeClient, newClient } from "./client";
import { RedisSessionsError } from "./errors";
import { createToken, prepareSession, SESSION_FIELDS } from "./session";
import type { RedisSessionsOptions, Session, SessionDataShape, SetData } from "./types";
import { now, omitKeys, splitAtFirstColon } from "./util";
import type { ValidationInput } from "./validation";
import { validate } from "./validation";

export type { RedisSessionsErrorCode } from "./errors";
export { RedisSessionsError } from "./errors";
export type { RedisSessionsOptions, Session, SessionDataShape, SessionValue, SetData } from "./types";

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
	`wipe`: *optional* Default: `600`. The interval in seconds after which the timed out sessions are wiped. Values below 10 are set to 10.
	`cachetime` (Number) *optional* Default: `0`. Number of seconds to cache sessions in memory.
	`cachemax` (Number) *optional* Default: `5000`. Maximum number of sessions stored in the cache.

 Events:

	`error`: Errors of the Redis clients and of the wiper. The clients connect again automatically.
	If no listener is attached, the errors are ignored (they do not stop the process).
*/
class RedisSessions<SessionData extends SessionDataShape> extends EventEmitter {
	// redis name space
	private readonly redisns: string;
	// redis client
	private readonly redis: RedisClient;
	// cache of sessions, null if the cache is off
	private readonly cache: SessionCache<SessionData> | null = null;
	// redissub is used to wipe cache on set/kill
	private readonly redissub: RedisClient | null = null;
	// deletes sessions from redis based on ttl
	private wiperInterval: ReturnType<typeof setInterval> | null = null;
	// true while a wipe runs, so that two wipes never run at the same time
	private wiping = false;
	// handles async work of connecting redissub and subscribing to channel
	private subscribed = false;
	private readonly toSubscribe: Promise<boolean> = Promise.resolve(true);
	// handles async work of connecting to redis
	private connected = false;
	private readonly toConnect: Promise<boolean>;
	// resolves at the first error of the main client before it is connected (Redis can not be reached)
	private readonly connectFailed: Promise<void>;
	private resolveConnectFailed: () => void = () => {};
	// rejects when `quit()` is called. Calls that still wait for a connection then stop with an error.
	private readonly closedSignal: Promise<never>;
	private rejectClosed: (err: Error) => void = () => {};

	constructor(options?: RedisSessionsOptions) {
		super();
		const redisSessionsOptions = options || {};
		this.redisns = `${redisSessionsOptions.namespace ?? "rs"}:`;

		this.connectFailed = new Promise<void>((resolve) => {
			this.resolveConnectFailed = resolve;
		});
		this.closedSignal = new Promise<never>((_resolve, reject) => {
			this.rejectClosed = reject;
		});
		// Nobody must handle this rejection. Only waiting calls see it.
		this.closedSignal.catch(() => {});

		this.redis = newClient(redisSessionsOptions);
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
			this.cache = new SessionCache<SessionData>(redisSessionsOptions.cachetime, redisSessionsOptions.cachemax);
			// Setup the Redis subscriber to listen for changes
			this.redissub = newClient(redisSessionsOptions);
			this.redissub.on("error", (err: Error) => {
				this._emitError(err);
			});
			this.toSubscribe = this.subscribe(this.redissub, this.cache);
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
		validate(options, ["app", "deltaTime"]);
		const count = await this.redis.zCount(`${this.redisns}${options.app}:_users`, now() - options.deltaTime, "+inf");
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
	public async create(options: {
		app: string;
		id: string;
		ip: string;
		ttl?: number | undefined;
		d?: SessionData | undefined;
		no_resave?: boolean | undefined;
	}): Promise<{ token: string }> {
		await this.ready();
		// `d` is optional. It is only validated when it is given. The options object of the caller is not changed.
		const d = options.d;
		validate(options, d ? ["app", "id", "ip", "ttl", "d", "no_resave"] : ["app", "id", "ip", "ttl", "no_resave"]);
		const token = createToken();
		const ttl = options.ttl ?? 7200;
		// Prepopulate the multi statement
		const mc = this._createMultiStatement(options.app, token, options.id, ttl, false);
		mc.sAdd(`${this.redisns}${options.app}:us:${options.id}`, token);
		// Create the default session hash
		const thesession: Record<string, string | number> = {
			id: options.id,
			r: 1,
			w: 1,
			ip: options.ip,
			la: now(),
			ttl,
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
		const created = resp[4];
		if (typeof created !== "number" || created < 4) {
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
		_noupdate?: boolean | undefined;
		/** @deprecated Internal flag. Skips the cache read. */
		_nocache?: boolean | undefined;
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
		validate(options, ["app", "token"]);
		// No stats update: the session is deleted next.
		const resp = await this._get({ app: options.app, token: options.token, _noupdate: true });
		if (!resp) {
			return { kill: 0 };
		}
		return await this._kill({ id: resp.id, app: options.app, token: options.token });
	}

	/* Killall

	Kill all sessions of a single app

	Parameters:

	* `app` must be [a-zA-Z0-9_-] and 3-20 chars long
	*/
	public async killall(options: { app: string }): Promise<{ kill: number }> {
		await this.ready();
		validate(options, ["app"]);
		// First we need to get all sessions of the app
		const appsessionkey = `${this.redisns}${options.app}:_sessions`;
		const appuserkey = `${this.redisns}${options.app}:_users`;
		const resp = await this.redis.zRange(appsessionkey, 0, -1);
		if (resp.length === 0) {
			return { kill: 0 };
		}
		const globalkeys = [];
		const tokenkeys = [];
		const ids = [];
		for (const e of resp) {
			// Member format: `{token}:{id}`. The id can contain ":".
			const [token, id] = splitAtFirstColon(e);
			globalkeys.push(`${options.app}:${e}`);
			tokenkeys.push(`${this.redisns}${options.app}:${token}`);
			ids.push(id);
		}
		const userkeys = [...new Set(ids)];
		const ussets = userkeys.map((id) => `${this.redisns}${options.app}:us:${id}`);
		const mc = this.redis.multi();
		mc.zRem(appsessionkey, resp);
		mc.zRem(appuserkey, userkeys);
		mc.zRem(`${this.redisns}SESSIONS`, globalkeys);
		mc.del(ussets);
		mc.del(tokenkeys);

		if (this.cache) {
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
		validate(options, ["app", "id"]);
		const resp = await this.redis.sMembers(`${this.redisns}${options.app}:us:${options.id}`);
		if (resp.length === 0) {
			return { kill: 0 };
		}
		const mc = this.redis.multi();
		if (this.cache) {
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
			if (this.cache) {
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
		this.cache?.clear();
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
	public async set(options: { app: string; token: string; d: SetData<SessionData>; no_resave?: boolean | undefined }): Promise<Session<SessionData> | null> {
		await this.ready();
		validate(options as ValidationInput, ["app", "token", "d", "no_resave"]);

		// Get the session
		const time = now();
		const resp = await this._get({ app: options.app, token: options.token, _noupdate: true, _nocache: true }, time);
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
		const d = (resp.d ? { ...omitKeys(resp.d, nullkeys), ...omitKeys(options.d, nullkeys) } : omitKeys(options.d, nullkeys)) as unknown as SessionData;
		resp.d = d;
		// We now have a cleaned version of resp.d ready to save back to Redis.
		// If resp.d contains no keys we want to delete the `d` key within the hash though.
		const thekey = `${this.redisns}${options.app}:${options.token}`;
		const mc = this._createMultiStatement(options.app, options.token, resp.id, resp.ttl, resp.no_resave, time);
		// The HINCRBY reply comes after the commands of `_createMultiStatement`
		const wIndex = this._multiStatementLength(resp.no_resave);
		mc.hIncrBy(thekey, "w", 1);
		// Only update the `la` (last access) value if more than 1 second idle
		if (resp.idle > 1) {
			mc.hSet(thekey, "la", time);
		}
		if (Object.keys(d).length > 0) {
			mc.hSet(thekey, "d", JSON.stringify(d));
		} else {
			mc.hDel(thekey, "d");
			// `resp` is a new object from `prepareSession` (no cache with `_noupdate`), so a delete is safe here.
			delete resp.d;
		}

		if (this.cache) {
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
		validate(options, ["app", "deltaTime"]);

		// https://redis.io/commands/zrevrangebyscore/
		const resp = await this.redis.zRange(`${this.redisns}${options.app}:_sessions`, "+inf", now() - options.deltaTime, {
			BY: "SCORE",
			REV: true,
		});
		const tokens = resp.map((e) => splitAtFirstColon(e)[0]);
		return this._returnSessions(options, tokens);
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
		validate(options, ["app", "id"]);

		const resp = await this.redis.sMembers(`${this.redisns}${options.app}:us:${options.id}`);
		return await this._returnSessions(options, resp);
	}

	// Helpers

	// to handle async work of constructor
	private async connect(): Promise<boolean> {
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
	`time`: the time to use for the idle calculation and the writes.
	*/
	private async _get(
		options: { app: string; token: string; _noupdate?: boolean | undefined; _nocache?: boolean | undefined },
		time: number = now(),
	): Promise<Session<SessionData> | null> {
		await this.ready();
		validate(options, ["app", "token"]);
		const cachekey = `${options.app}:${options.token}`;
		if (this.cache && !options._nocache) {
			// Try to find the session in cache. The cache returns a copy.
			const cached = this.cache.get(cachekey);
			if (cached) {
				return cached;
			}
		}
		const thekey = `${this.redisns}${cachekey}`;

		// Only a read with stats update writes to the cache. Register it, so that an invalidation during the read is seen.
		const pending = this.cache && !options._noupdate ? this.cache.beginRead(cachekey) : null;
		let resp: (string | null)[];
		try {
			resp = await this.redis.hmGet(thekey, SESSION_FIELDS);
		} finally {
			if (this.cache && pending) {
				this.cache.endRead(cachekey, pending);
			}
		}
		const o = prepareSession<SessionData>(resp, time);
		if (o === null) {
			return null;
		}
		// Secret switch to disable updating the stats - we don't need this when we kill a session
		if (options._noupdate) {
			return o;
		}
		// Do not cache data that was read before a `set()` or `kill*()` of this session (invalidation during the read).
		this.cache?.set(cachekey, o, pending);
		// Update the counters
		const mc = this._createMultiStatement(options.app, options.token, o.id, o.ttl, o.no_resave, time);
		mc.hIncrBy(thekey, "r", 1);
		if (o.idle > 1) {
			mc.hSet(thekey, "la", time);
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
		if (this.cache) {
			await this.subscriberReady();
			mc.publish(`${this.redisns}cache`, `${options.app}:${options.token}`);
		}
		const resp = await mc.exec();
		if (Number(resp[4]) === 0) {
			await this.redis.zRem(`${this.redisns}${options.app}:_users`, `${options.id}`);
		}
		return { kill: Number(resp[3]) };
	}

	// Number of commands that `_createMultiStatement` adds
	private _multiStatementLength(no_resave?: boolean): number {
		return no_resave ? 4 : 3;
	}

	private _createMultiStatement(app: string, token: string, id: string, ttl: number, no_resave?: boolean, time: number = now()) {
		const multi = this.redis.multi();
		multi.zAdd(`${this.redisns}${app}:_sessions`, { score: time, value: `${token}:${id}` });
		multi.zAdd(`${this.redisns}${app}:_users`, { score: time, value: id });
		multi.zAdd(`${this.redisns}SESSIONS`, { score: time + ttl, value: `${app}:${token}:${id}` });
		if (no_resave) {
			// `ttl` is the remaining time at `time`. Write `la` with it, so that the expiry time (la + ttl) stays the same.
			multi.hSet(`${this.redisns}${app}:${token}`, { ttl, la: time });
		}
		return multi;
	}

	private async _returnSessions(options: { app: string }, tokens: string[]): Promise<{ sessions: Session<SessionData>[] }> {
		if (tokens.length === 0) {
			return { sessions: [] };
		}
		const mc = this.redis.multi();
		for (const token of tokens) {
			mc.hmGet(`${this.redisns}${options.app}:${token}`, SESSION_FIELDS);
		}
		const resp = await mc.exec();
		const time = now();
		const sessions: Session<SessionData>[] = [];
		for (const e of resp) {
			if (!Array.isArray(e)) {
				throw new TypeError("Critical Error in return Session2");
			}
			const fields: (string | null)[] = [];
			for (const reply of e) {
				if (typeof reply === "string" || typeof reply === "number") {
					fields.push(reply.toString());
				} else if (reply === null) {
					fields.push(reply);
				} else {
					throw new Error("Critical Error in return Session");
				}
			}
			const session = prepareSession<SessionData>(fields, time);
			if (session) {
				sessions.push(session);
			}
		}
		return { sessions };
	}

	// handle redissub from constructor because of async
	private async subscribe(redissub: RedisClient, cache: SessionCache<SessionData>): Promise<boolean> {
		await redissub.connect();
		await redissub.subscribe(`${this.redisns}cache`, (message) => {
			cache.invalidate(message);
		});
		return true;
	}

	// Wipe old sessions
	//
	// Called by internal housekeeping every `options.wipe` seconds
	private async _wipe(): Promise<void> {
		// A slow wipe must not overlap with the next one
		if (this.wiping) {
			return;
		}
		this.wiping = true;
		try {
			await this.ready();
			const resp = await this.redis.zRangeByScore(`${this.redisns}SESSIONS`, "-inf", now());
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
	}
}

export default RedisSessions;

// CommonJS interop: `require("redis-sessions")` gives the class.
// `require("redis-sessions").default` and `import RedisSessions from "redis-sessions"` keep working.
// The named export `RedisSessionsError` is a property of the class for the same reason.
module.exports = RedisSessions;
Object.defineProperty(RedisSessions, "default", { value: RedisSessions });
Object.defineProperty(RedisSessions, "RedisSessionsError", { value: RedisSessionsError });
Object.defineProperty(RedisSessions, "__esModule", { value: true });
