import type { RedisClientOptions } from "redis";

/** Allowed value types in the session data object `d`. */
export type SessionValue = string | boolean | number;

/** Shape of the session data object `d`. */
export type SessionDataShape = Record<string, SessionValue>;

export type RedisSessionsOptions = {
	/** The Redis port. Default: `6379`. */
	port?: number | undefined;
	/** The Redis host. Default: `127.0.0.1`. */
	host?: string | undefined;
	/** node-redis client options. `url` wins over `host`/`port`. */
	options?: RedisClientOptions | undefined;
	/** Prefix for all Redis keys of this module. Default: `rs`. */
	namespace?: string | undefined;
	/** Interval of the cleanup of expired sessions, in seconds. Default: `600`. Minimum `10`. `0` turns it off. */
	wipe?: number | undefined;
	/** Cache time in seconds. Default: `0` (no cache). */
	cachetime?: number | undefined;
	/** Maximum number of cached sessions. Default: `5000`. */
	cachemax?: number | undefined;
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
