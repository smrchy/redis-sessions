import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { RedisSessionsApp } from "./app";
import { SessionCache } from "./cache";
import type { RedisClient } from "./client";
import { closeClient, newClient } from "./client";
import { RedisSessionsError } from "./errors";
import { createToken, prepareSession, SESSION_FIELDS } from "./session";
import type { RedisSessionsEvents, RedisSessionsOptions, Session, SessionDataShape, SetData } from "./types";
import { now, omitKeys, splitAtFirstColon } from "./util";
import type { ValidationInput } from "./validation";
import { validate } from "./validation";

export { RedisSessionsApp } from "./app";
export type { RedisSessionsErrorCode } from "./errors";
export { RedisSessionsError } from "./errors";
export type {
	RedisSessionsClient,
	RedisSessionsEvents,
	RedisSessionsOptions,
	Session,
	SessionDataShape,
	SessionValue,
	SetData,
} from "./types";

// Number of sessions that the wiper deletes at the same time.
const WIPE_BATCH_SIZE = 100;

/**
 * Session store on Redis.
 *
 * @typeParam SessionData - Type of the session data object `d`. Values can be string, number or boolean.
 *
 * @example
 * import RedisSessions from "redis-sessions";
 *
 * const rs = new RedisSessions<{ name: string; visits?: number }>({ host: "127.0.0.1" });
 * rs.on("error", (err) => console.error(err)); // optional: Redis connection errors
 *
 * const { token } = await rs.create({ app: "myapp", id: "user1", ip: "127.0.0.1", d: { name: "Ann" } });
 * const session = await rs.get({ app: "myapp", token });
 *
 * @remarks
 * Events: `error` – errors of the Redis connections and of the cleanup of expired sessions. The connections are opened
 * again automatically. Without an `error` listener, the errors are ignored (they do not stop the process).
 */
class RedisSessions<SessionData extends SessionDataShape> extends EventEmitter<RedisSessionsEvents> {
	// redis name space
	private readonly redisns: string;
	// redis client
	private readonly redis: RedisClient;
	// true if this instance created the main client (and closes it in `quit()`)
	private readonly ownsRedis: boolean;
	// error listener on the main client (removed in `quit()` if the client is not owned)
	private readonly onRedisError: (err: Error) => void;
	// cache of sessions, null if the cache is off
	private readonly cache: SessionCache<SessionData> | null = null;
	// redissub is used to wipe cache on set/kill
	private readonly redissub: RedisClient | null = null;
	// deletes sessions from redis based on ttl
	private wiperInterval: ReturnType<typeof setInterval> | null = null;
	// wiper interval in seconds (0 = off)
	private readonly wipeSeconds: number = 0;
	// use a Redis lock, so that only one instance wipes per interval
	private readonly wipeLock: boolean;
	// value of the wipe lock key of this instance
	private readonly instanceId: string = randomUUID();
	// true while a wipe runs, so that two wipes never run at the same time
	private wiping = false;
	// max. time in ms to wait for the first connection (undefined = no limit)
	private readonly readyTimeout: number | undefined;
	// seconds added to the ttl for a Redis EXPIRE on the session hash (undefined = no EXPIRE)
	private readonly expireMargin: number | undefined;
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

	/**
	 * Creates an instance and starts the connection to Redis.
	 *
	 * @param options - Connection, cache and cleanup options. All are optional. See {@link RedisSessionsOptions}.
	 * @throws {@link RedisSessionsError} (code `invalidValue`) if `readyTimeout` or `expireMargin` is not a number >= 0.
	 */
	constructor(options?: RedisSessionsOptions) {
		super();
		const redisSessionsOptions = options || {};
		this.redisns = `${redisSessionsOptions.namespace ?? "rs"}:`;
		this.readyTimeout = checkOptionalNumber(redisSessionsOptions.readyTimeout, "readyTimeout");
		this.expireMargin = checkOptionalNumber(redisSessionsOptions.expireMargin, "expireMargin");
		this.wipeLock = redisSessionsOptions.wipeLock === true;

		this.connectFailed = new Promise<void>((resolve) => {
			this.resolveConnectFailed = resolve;
		});
		this.closedSignal = new Promise<never>((_resolve, reject) => {
			this.rejectClosed = reject;
		});
		// Nobody must handle this rejection. Only waiting calls see it.
		this.closedSignal.catch(() => {});

		const ownClient = redisSessionsOptions.client as RedisClient | undefined;
		this.redis = ownClient ?? newClient(redisSessionsOptions);
		this.ownsRedis = ownClient === undefined;
		// node-redis stops the process on an `error` event without listener. The client connects again by itself.
		this.onRedisError = (err: Error) => {
			this.resolveConnectFailed();
			this._emitError(err);
		};
		this.redis.on("error", this.onRedisError);

		// to handle async connect of client
		this.toConnect = this.connect();
		// A rejected connect must not be an unhandled rejection. The next call gets the error.
		this.toConnect.catch(() => {});

		if (redisSessionsOptions.cachetime && redisSessionsOptions.cachetime > 0) {
			this.cache = new SessionCache<SessionData>(redisSessionsOptions.cachetime, redisSessionsOptions.cachemax);
			// Setup the Redis subscriber to listen for changes. With an own client, a duplicate of it is used.
			this.redissub = ownClient ? ownClient.duplicate() : newClient(redisSessionsOptions);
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
			this.wipeSeconds = wipe;
			this.wiperInterval = setInterval(() => {
				this._wipe().catch((err: Error) => {
					this._emitError(err);
				});
			}, wipe * 1000);
			// The timer alone does not keep the process alive. The Redis connection does that while it is open.
			this.wiperInterval.unref();
		}
	}

	/**
	 * Returns a helper for the sessions of one app: the same methods, without the `app` parameter.
	 *
	 * @param app - The app name. 3–20 chars from `[a-zA-Z0-9_-]`.
	 * @throws {@link RedisSessionsError} if `app` is missing or invalid.
	 *
	 * @example
	 * const sessions = rs.app("myapp");
	 * const { token } = await sessions.create({ id: "user1", ip: "127.0.0.1" });
	 */
	public app(app: string): RedisSessionsApp<SessionData> {
		validate({ app }, ["app"]);
		return new RedisSessionsApp<SessionData>(this, app);
	}

	/**
	 * Number of active users (unique ids, not sessions) of an app within the last `deltaTime` seconds.
	 *
	 * @param options.app - The app name. 3–20 chars from `[a-zA-Z0-9_-]`.
	 * @param options.deltaTime - Time window in seconds (integer >= 10), e.g. 600 for the last 10 minutes.
	 * @throws {@link RedisSessionsError} for invalid parameters.
	 */
	public async activity(options: { app: string; deltaTime: number }): Promise<{ activity: number }> {
		await this.ready();
		validate(options, ["app", "deltaTime"]);
		const count = await this.redis.zCount(`${this.redisns}${options.app}:_users`, now() - options.deltaTime, "+inf");
		return { activity: count };
	}

	/**
	 * Creates a session.
	 *
	 * @param options.app - The app name. 3–20 chars from `[a-zA-Z0-9_-]`.
	 * @param options.id - The user id. 1 or more chars, no line breaks. One id can have many sessions.
	 * @param options.ip - IP address of the user. 1–39 chars.
	 * @param options.ttl - Session timeout in seconds (integer >= 10). Default: 7200.
	 * @param options.d - Session data. Values: string, number, boolean, or `null` (not stored).
	 * @param options.no_resave - If `true`, the session is not extended on access. It expires exactly `ttl` seconds after creation.
	 * @returns The token of the new session (64 chars).
	 * @throws {@link RedisSessionsError} for invalid parameters.
	 *
	 * @example
	 * const { token } = await rs.create({ app: "forum", id: "user1234", ip: "156.78.90.12", ttl: 3600 });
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
		const thekey = `${this.redisns}${options.app}:${token}`;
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
		mc.hSet(thekey, thesession);
		this._addExpire(mc, thekey, ttl);
		// Run the redis statement
		const resp = await mc.exec();
		// Returns the number of new fields in the hash
		const created = resp[4];
		if (typeof created !== "number" || created < 4) {
			throw new Error("Unknown Error");
		}
		return { token: token };
	}

	/**
	 * Gets a session and extends it (unless it is a `no_resave` session).
	 *
	 * With the cache on, the session can come from the cache. Then `r` and `idle` do not change, and the session is not
	 * extended in Redis.
	 *
	 * Note: if `d` was not given in `create` and only some keys were set with `set`, the returned `d` can be missing
	 * keys of the `SessionData` type.
	 *
	 * @param options.app - The app name.
	 * @param options.token - The session token (64 chars).
	 * @returns The session, or `null` if it does not exist or is expired.
	 * @throws {@link RedisSessionsError} for invalid parameters.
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

	/**
	 * Kills a session.
	 *
	 * @param options.app - The app name.
	 * @param options.token - The session token.
	 * @returns `{ kill: 1 }` if the session was killed, `{ kill: 0 }` if it was not found.
	 * @throws {@link RedisSessionsError} for invalid parameters.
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

	/**
	 * Kills all sessions of an app.
	 *
	 * @param options.app - The app name.
	 * @returns The number of killed sessions.
	 * @throws {@link RedisSessionsError} for invalid parameters.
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

	/**
	 * Kills all sessions of one id in an app (e.g. log out a user on all devices).
	 *
	 * @param options.app - The app name.
	 * @param options.id - The user id.
	 * @returns The number of killed sessions.
	 * @throws {@link RedisSessionsError} for invalid parameters.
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

	/**
	 * Pings the Redis server.
	 *
	 * @returns `"PONG"`
	 */
	public async ping(): Promise<string> {
		await this.ready();
		return await this.redis.ping();
	}

	/**
	 * Stops the cleanup of expired sessions, clears the cache and closes the Redis connections.
	 * A client given with the `client` option is not closed. After `quit()` the process can stop.
	 */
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
		const closing: Promise<void>[] = [];
		if (this.ownsRedis) {
			// `close()` waits for pending commands. It replaces `quit()`, which is deprecated since node-redis 5.
			closing.push(closeClient(this.redis));
		} else {
			this.redis.off("error", this.onRedisError);
		}
		if (this.redissub) {
			closing.push(closeClient(this.redissub));
		}
		await Promise.all(closing);
	}

	/**
	 * Same as {@link RedisSessions.quit}. Lets you use `await using rs = new RedisSessions()`.
	 */
	public async [Symbol.asyncDispose](): Promise<void> {
		await this.quit();
	}

	/**
	 * Sets, changes or deletes keys of the session data `d`.
	 *
	 * Keys with the value `null` are deleted. Keys that are not given do not change.
	 *
	 * @param options.app - The app name.
	 * @param options.token - The session token.
	 * @param options.d - Object with 1 or more keys. Values: string, number, boolean or `null` (delete the key).
	 * @returns The changed session, or `null` if the session does not exist.
	 * @throws {@link RedisSessionsError} for invalid parameters.
	 *
	 * @example
	 * await rs.set({ app: "myapp", token, d: { unread_msgs: null, last_action: "/read/msg/2121" } });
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
		this._addExpire(mc, thekey, resp.ttl);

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

	/**
	 * Sessions of an app that were active within the last `deltaTime` seconds. Can return a lot of data.
	 *
	 * @param options.app - The app name.
	 * @param options.deltaTime - Time window in seconds (integer >= 10).
	 * @throws {@link RedisSessionsError} for invalid parameters.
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

	/**
	 * All sessions of one id in an app (e.g. all devices of a user).
	 *
	 * @param options.app - The app name.
	 * @param options.id - The user id.
	 * @throws {@link RedisSessionsError} for invalid parameters.
	 */
	public async soid(options: { app: string; id: string }): Promise<{ sessions: Session<SessionData>[] }> {
		await this.ready();
		validate(options, ["app", "id"]);

		const resp = await this.redis.sMembers(`${this.redisns}${options.app}:us:${options.id}`);
		return await this._returnSessions(options, resp);
	}

	// Helpers

	// to handle async work of constructor. An own client that is already open is not connected again.
	private async connect(): Promise<boolean> {
		if (this.redis.isReady) {
			return true;
		}
		if (this.redis.isOpen) {
			// Somebody else connects this client. Wait for it. Errors do not end the wait: node-redis tries again.
			await new Promise<void>((resolve) => {
				this.redis.once("ready", () => resolve());
			});
			return true;
		}
		await this.redis.connect();
		return true;
	}

	// Waits for `promise`, but not longer than `readyTimeout` and not after `quit()`
	private async waitForConnection(promise: Promise<unknown>): Promise<void> {
		const waits: Promise<unknown>[] = [promise, this.closedSignal];
		let timer: ReturnType<typeof setTimeout> | undefined;
		const readyTimeout = this.readyTimeout;
		if (readyTimeout !== undefined) {
			waits.push(
				new Promise<never>((_resolve, reject) => {
					timer = setTimeout(() => {
						reject(new RedisSessionsError("connectionTimeout", `No connection to Redis within ${readyTimeout} ms`));
					}, readyTimeout);
				}),
			);
		}
		try {
			await Promise.race(waits);
		} finally {
			clearTimeout(timer);
		}
	}

	// Waits for the first connection of the main client
	private async ready(): Promise<void> {
		if (!this.connected) {
			await this.waitForConnection(this.toConnect);
			this.connected = true;
		}
	}

	// Waits until the subscriber listens. Cache invalidation messages must not get lost.
	private async subscriberReady(): Promise<void> {
		if (!this.subscribed) {
			await this.waitForConnection(this.toSubscribe);
			this.subscribed = true;
		}
	}

	// Gives an error to the `error` listeners. Without a listener the error is ignored.
	private _emitError(err: Error): void {
		if (this.listenerCount("error") > 0) {
			this.emit("error", err);
		}
	}

	// Adds an EXPIRE on the session hash, if the `expireMargin` option is set. Always the last command, so that the
	// positions of the other replies do not change.
	private _addExpire(mc: ReturnType<RedisClient["multi"]>, key: string, ttl: number): void {
		if (this.expireMargin !== undefined) {
			mc.expire(key, Math.max(1, Math.ceil(ttl + this.expireMargin)));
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
		this._addExpire(mc, thekey, o.ttl);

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
			if (this.wipeLock && !(await this._acquireWipeLock())) {
				// Another instance wipes in this interval
				return;
			}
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

	// Sets the wipe lock if no other instance holds it. The lock expires 1 s before the next interval of this instance.
	private async _acquireWipeLock(): Promise<boolean> {
		const lockMs = Math.max(1000, ((this.wipeSeconds || 10) - 1) * 1000);
		const result = await this.redis.set(`${this.redisns}wipelock`, this.instanceId, {
			condition: "NX",
			expiration: { type: "PX", value: lockMs },
		});
		return result !== null;
	}
}

// Returns undefined for undefined, else the number. Throws if it is not a finite number >= 0.
function checkOptionalNumber(value: number | undefined, name: string): number | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		throw new RedisSessionsError("invalidValue", `${name} must be a number >= 0`);
	}
	return value;
}

export { RedisSessions };
export default RedisSessions;

// CommonJS interop: `require("redis-sessions")` gives the class.
// `require("redis-sessions").default`, `import RedisSessions from "redis-sessions"` and the named exports keep working,
// because they are also properties of the class.
module.exports = RedisSessions;
Object.defineProperty(RedisSessions, "default", { value: RedisSessions });
Object.defineProperty(RedisSessions, "RedisSessions", { value: RedisSessions });
Object.defineProperty(RedisSessions, "RedisSessionsError", { value: RedisSessionsError });
Object.defineProperty(RedisSessions, "RedisSessionsApp", { value: RedisSessionsApp });
Object.defineProperty(RedisSessions, "__esModule", { value: true });
