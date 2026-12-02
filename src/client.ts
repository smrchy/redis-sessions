import type { RedisClientOptions } from "redis";
import { createClient } from "redis";
import type { RedisSessionsOptions } from "./types";

export type RedisClient = ReturnType<typeof createClient>;

// Builds the node-redis client options.
// `options.url` wins. Else the order is: `host`/`port` option, then `options.socket.host`/`port`, then the defaults.
// The options object of the caller is not changed.
export function clientOptions(redisSessionsOptions: RedisSessionsOptions): RedisClientOptions {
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

// Creates a client with the options of redis-sessions
export function newClient(redisSessionsOptions: RedisSessionsOptions): RedisClient {
	return createClient(clientOptions(redisSessionsOptions));
}

// Closes a client. A client that is not connected (Redis can not be reached) is destroyed, because `close()` would never end.
export async function closeClient(client: RedisClient): Promise<void> {
	if (client.isReady) {
		await client.close();
	} else if (client.isOpen) {
		client.destroy();
	}
}
