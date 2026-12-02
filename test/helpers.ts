// Shared helpers for the tests.

import { setTimeout as sleep } from "node:timers/promises";
import { createClient } from "redis";
import type { RedisClient } from "../src/client";

// A plain Redis client for checks of the stored data
export function rawClient(): RedisClient {
	return createClient();
}

// Deletes all keys of a namespace
export async function deleteNamespace(raw: RedisClient, namespace: string): Promise<void> {
	const keys: string[] = [];
	for await (const batch of raw.scanIterator({ MATCH: `${namespace}:*` })) {
		keys.push(...batch);
	}
	if (keys.length > 0) {
		await raw.del(keys);
	}
}

let appCounter = 0;
// Returns a new app name for each call, so that tests do not share data
export function uniqueApp(prefix = "app"): string {
	appCounter++;
	return `${prefix}_${appCounter}`;
}

/*
Test clock. Moves `Date.now()` and `performance.now()` forward without real waits.

- Session expiry, `idle` and the activity scores use `Date.now()`.
- The cache (lru-cache) uses `performance.now()`.
- Timers (`setTimeout`) are not changed, so node-redis works as usual.
*/
export type TestClock = {
	advance: (seconds: number) => Promise<void>;
	uninstall: () => void;
};

export function installClock(): TestClock {
	const realDateNow = Date.now;
	const realPerformanceNow = performance.now.bind(performance);
	let offset = 0;
	Date.now = () => realDateNow() + offset;
	performance.now = () => realPerformanceNow() + offset;
	return {
		advance: async (seconds: number) => {
			offset += seconds * 1000;
			// lru-cache keeps the current time for 1 ms. Wait a little, so that it reads the new time.
			await sleep(5);
		},
		uninstall: () => {
			Date.now = realDateNow;
			performance.now = realPerformanceNow;
		},
	};
}
