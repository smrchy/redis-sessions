// Outage test: Redis goes down and comes back while the app runs.
// Starts its own `redis-server` on a free port. Skipped if `redis-server` is not installed,
// except when REQUIRE_REDIS_SERVER=1 is set (CI).

import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { after, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createClient } from "redis";
import RedisSessions from "../src/index";

const hasRedisServer = !spawnSync("redis-server", ["--version"]).error;
const skip = !hasRedisServer && process.env.REQUIRE_REDIS_SERVER !== "1" ? "redis-server is not installed" : false;

async function freePort(): Promise<number> {
	return await new Promise((resolve, reject) => {
		const server = createServer();
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			server.close(() => {
				if (address && typeof address === "object") {
					resolve(address.port);
				} else {
					reject(new Error("no port"));
				}
			});
		});
	});
}

function startRedis(port: number): ChildProcess {
	return spawn("redis-server", ["--port", String(port), "--save", "", "--appendonly", "no"], { stdio: "ignore" });
}

// Waits until the Redis server on the port answers
async function waitForRedis(port: number): Promise<void> {
	for (let i = 0; i < 50; i++) {
		const client = createClient({ socket: { port, reconnectStrategy: false } });
		client.on("error", () => {});
		try {
			await client.connect();
			await client.close();
			return;
		} catch {
			await sleep(100);
		}
	}
	throw new Error(`redis-server on port ${port} did not start`);
}

// Waits until the check returns true
async function waitFor(check: () => Promise<boolean>, what: string): Promise<void> {
	for (let i = 0; i < 100; i++) {
		if (await check()) {
			return;
		}
		await sleep(100);
	}
	throw new Error(`timeout: ${what}`);
}

describe("Redis outage while the app runs", { skip }, () => {
	let port = 0;
	let server: ChildProcess | null = null;
	let a: RedisSessions<{ v: number }>;
	let b: RedisSessions<{ v: number }>;
	const errorsA: Error[] = [];
	const app = "outage";

	before(async () => {
		port = await freePort();
		server = startRedis(port);
		await waitForRedis(port);
		a = new RedisSessions({ port, wipe: 0, cachetime: 30 });
		b = new RedisSessions({ port, wipe: 0, cachetime: 30 });
		a.on("error", (err: Error) => errorsA.push(err));
		b.on("error", () => {});
	});

	after(async () => {
		await a.quit();
		await b.quit();
		server?.kill("SIGKILL");
	});

	it("works before the outage", async () => {
		const { token } = await a.create({ app, id: "u1", ip: "127.0.0.1", d: { v: 1 } });
		assert.deepEqual((await a.get({ app, token }))?.d, { v: 1 });
	});

	it("survives the outage, emits errors, and a call during the outage completes when Redis is back", async () => {
		server?.kill("SIGKILL");
		await waitFor(async () => errorsA.length > 0, "error event after the server stopped");
		const pending = a.ping();
		await sleep(500);
		server = startRedis(port);
		assert.equal(await pending, "PONG");
	});

	it("works after the outage, and the cache invalidation between instances works again", async () => {
		// Both subscribers must listen again before the test changes data
		await waitFor(async () => {
			const raw = createClient({ socket: { port } });
			await raw.connect();
			const listeners = (await raw.pubSubNumSub("rs:cache"))["rs:cache"] ?? 0;
			await raw.close();
			return listeners >= 2;
		}, "both subscribers listen again");
		const { token } = await b.create({ app, id: "u2", ip: "127.0.0.1", d: { v: 1 } });
		assert.equal((await a.get({ app, token }))?.d?.v, 1);
		await b.set({ app, token, d: { v: 2 } });
		await waitFor(async () => (await a.get({ app, token }))?.d?.v === 2, "cache of instance a is invalidated");
	});
});
