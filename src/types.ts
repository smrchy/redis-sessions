import type { RedisClientOptions, RedisClientType } from "redis";

/** Allowed value types in the session data object `d`. */
export type SessionValue = string | boolean | number;

/** Shape of the session data object `d`. */
export type SessionDataShape = Record<string, SessionValue>;

/**
 * A node-redis client that redis-sessions can use (option `client`).
 * Clients of the `redis` package and of `@redis/client` are accepted, with RESP2 or RESP3.
 * The client must use the default type mapping (strings, not buffers).
 */
// biome-ignore lint/suspicious/noExplicitAny: node-redis client types are invariant in their generics. `any` accepts clients with all modules, scripts and RESP versions.
export type RedisSessionsClient = RedisClientType<any, any, any, any, any>;

/** Events of a `RedisSessions` instance. */
export type RedisSessionsEvents = {
	/** Errors of the Redis connections and of the cleanup of expired sessions. The connections are opened again automatically. */
	error: [err: Error];
};

export type RedisSessionsOptions = {
	/** The Redis port. Default: `6379`. Ignored when `client` is given. */
	port?: number | undefined;
	/** The Redis host. Default: `127.0.0.1`. Ignored when `client` is given. */
	host?: string | undefined;
	/** node-redis client options. `url` wins over `host`/`port`. Ignored when `client` is given. */
	options?: RedisClientOptions | undefined;
	/**
	 * Use this node-redis client instead of a new connection. If it is not connected, redis-sessions connects it.
	 * `quit()` does not close this client. The cache subscriber uses a duplicate of it, which `quit()` closes.
	 */
	client?: RedisSessionsClient | undefined;
	/** Prefix for all Redis keys of this module. Default: `rs`. */
	namespace?: string | undefined;
	/** Interval of the cleanup of expired sessions, in seconds. Default: `600`. Minimum `10`. `0` turns it off. */
	wipe?: number | undefined;
	/**
	 * Only one instance per namespace runs the cleanup in each `wipe` interval (Redis lock key `{namespace}:wipelock`).
	 * Default: `false` (each instance runs its own cleanup, as in 5.0).
	 */
	wipeLock?: boolean | undefined;
	/** Cache time in seconds. Default: `0` (no cache). */
	cachetime?: number | undefined;
	/** Maximum number of cached sessions. Default: `5000`. */
	cachemax?: number | undefined;
	/**
	 * Maximum time in ms that a call waits for the first connection to Redis. Then the call is rejected with a
	 * `RedisSessionsError` (code `connectionTimeout`). Default: no limit (the call waits, as in 5.0).
	 */
	readyTimeout?: number | undefined;
	/**
	 * Safety net for setups without a running cleanup: each write sets a Redis `EXPIRE` of `ttl + expireMargin` seconds
	 * on the session hash. Default: off. Do not use it if other clients extend sessions without setting the `EXPIRE`.
	 */
	expireMargin?: number | undefined;
};

type OptionalPropertyOf<T extends object> = Exclude<
	{
		[K in keyof T]: T extends Record<K, T[K]> ? never : K;
	}[keyof T],
	undefined
>;

/** Data for `set()`: optional keys can be `null` (delete the key). */
export type SetData<T extends SessionDataShape> = {
	[k in keyof T]?: k extends OptionalPropertyOf<T> ? T[k] | null : T[k];
};

export type Session<T extends SessionDataShape = SessionDataShape> = {
	id: string;
	r: number;
	w: number;
	ttl: number;
	idle: number;
	ip: string;
	d?: T;
	no_resave?: boolean;
};
