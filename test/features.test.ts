// Tests for the features of 5.2. All of them are opt-in or additive.

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createClient } from "redis";
import RedisSessions, { RedisSessions as NamedRedisSessions, RedisSessionsApp, RedisSessionsError } from "../src/index";
import { deleteNamespace, rawClient, uniqueApp } from "./helpers";

type Data = { name?: string; visits?: number };

// Access to private members for white-box checks
type Internals = {
	_wipe: () => Promise<void>;
	redis: { isOpen: boolean; listenerCount: (event: string) => number };
	redissub: { isOpen: boolean } | null;
};
function internals(rs: RedisSessions<Data>): Internals {
	return rs as unknown as Internals;
}

const namespace = "rstestfeat";
const ns = `${namespace}:`;

describe("5.2 features", () => {
	const raw = rawClient();
	const instances: RedisSessions<Data>[] = [];
	function instance(options: ConstructorParameters<typeof RedisSessions>[0] = {}): RedisSessions<Data> {
		const rs = new RedisSessions<Data>({ namespace, wipe: 0, ...options });
		instances.push(rs);
		return rs;
	}

	before(async () => {
		await raw.connect();
		await deleteNamespace(raw, namespace);
	});

	after(async () => {
		for (const rs of instances) {
			await rs.quit();
		}
		await deleteNamespace(raw, namespace);
		await raw.close();
	});

	describe("A2: named export", () => {
		it("RedisSessions is also a named export, for import and require()", () => {
			assert.equal(NamedRedisSessions, RedisSessions);
			const loaded = require("../src/index") as { RedisSessions: unknown; RedisSessionsApp: unknown };
			assert.equal(loaded.RedisSessions, RedisSessions);
			assert.equal(loaded.RedisSessionsApp, RedisSessionsApp);
		});
	});

	describe("A4: typed events", () => {
		it("only the error event can be used (compile-time check)", () => {
			const rs = instance();
			rs.on("error", (err) => {
				// `err` is typed as Error
				void err.message;
			});
			// @ts-expect-error only "error" exists
			rs.on("other", () => {});
			assert.ok(true);
		});
	});

	describe("B1: own client", () => {
		it("uses a connected client and does not close it on quit()", async () => {
			const client = createClient();
			await client.connect();
			const rs = new RedisSessions<Data>({ namespace, wipe: 0, client });
			const app = uniqueApp();
			const { token } = await rs.create({ app, id: "u1", ip: "127.0.0.1", d: { name: "Ann" } });
			assert.equal((await rs.get({ app, token }))?.d?.name, "Ann");
			const listenersBefore = client.listenerCount("error");
			await rs.quit();
			assert.equal(client.isOpen, true);
			assert.equal(await client.ping(), "PONG");
			// The error listener of redis-sessions is removed
			assert.equal(client.listenerCount("error"), listenersBefore - 1);
			await client.close();
		});
		it("connects a client that is not connected yet", async () => {
			const client = createClient();
			const rs = new RedisSessions<Data>({ namespace, wipe: 0, client });
			assert.equal(await rs.ping(), "PONG");
			assert.equal(client.isReady, true);
			await rs.quit();
			await client.close();
		});
		it("waits for a client that is still connecting", async () => {
			const client = createClient();
			const connecting = client.connect();
			const rs = new RedisSessions<Data>({ namespace, wipe: 0, client });
			assert.equal(await rs.ping(), "PONG");
			await connecting;
			await rs.quit();
			await client.close();
		});
		it("works with a RESP2 client: create, get, set, soid, kill", async () => {
			const client = createClient({ RESP: 2 });
			const rs = new RedisSessions<Data>({ namespace, wipe: 0, client });
			const app = uniqueApp();
			const { token } = await rs.create({ app, id: "u1", ip: "127.0.0.1", d: { name: "Ann" } });
			assert.equal((await rs.get({ app, token }))?.r, 1);
			assert.deepEqual((await rs.set({ app, token, d: { visits: 2 } }))?.d, { name: "Ann", visits: 2 });
			assert.equal((await rs.soid({ app, id: "u1" })).sessions.length, 1);
			assert.equal((await rs.activity({ app, deltaTime: 60 })).activity, 1);
			assert.deepEqual(await rs.kill({ app, token }), { kill: 1 });
			await rs.quit();
			await client.close();
		});
		it("with cache: the subscriber is a duplicate of the client, and quit() closes it", async () => {
			const client = createClient();
			const rs = new RedisSessions<Data>({ namespace, wipe: 0, client, cachetime: 10 });
			const app = uniqueApp();
			const { token } = await rs.create({ app, id: "u1", ip: "127.0.0.1" });
			await rs.set({ app, token, d: { visits: 1 } });
			assert.equal(internals(rs).redissub?.isOpen, true);
			await rs.quit();
			assert.equal(internals(rs).redissub?.isOpen, false);
			assert.equal(client.isOpen, true);
			await client.close();
		});
	});

	describe("B2: app helper", () => {
		it("has the same methods without the app parameter", async () => {
			const rs = instance();
			const sessions = rs.app(uniqueApp());
			assert.ok(sessions instanceof RedisSessionsApp);
			const { token } = await sessions.create({ id: "u1", ip: "127.0.0.1", d: { name: "Ann" } });
			await sessions.create({ id: "u1", ip: "127.0.0.2" });
			assert.equal((await sessions.get({ token }))?.d?.name, "Ann");
			assert.equal((await sessions.set({ token, d: { visits: 3 } }))?.d?.visits, 3);
			assert.equal((await sessions.activity({ deltaTime: 60 })).activity, 1);
			assert.equal((await sessions.soapp({ deltaTime: 60 })).sessions.length, 2);
			assert.equal((await sessions.soid({ id: "u1" })).sessions.length, 2);
			assert.deepEqual(await sessions.kill({ token }), { kill: 1 });
			assert.deepEqual(await sessions.killsoid({ id: "u1" }), { kill: 1 });
			await sessions.create({ id: "u2", ip: "127.0.0.1" });
			assert.deepEqual(await sessions.killall(), { kill: 1 });
		});
		it("uses the app of the helper, also when the caller gives another app", async () => {
			const rs = instance();
			const app = uniqueApp();
			const sessions = rs.app(app);
			// @ts-expect-error `app` is not a parameter of the helper
			const { token } = await sessions.create({ id: "u1", ip: "127.0.0.1", app: "other" });
			assert.notEqual(await rs.get({ app, token }), null);
		});
		it("throws at once for an invalid app", () => {
			const rs = instance();
			assert.throws(() => rs.app("a"), { name: "invalidFormat", message: "Invalid app format" });
		});
	});

	describe("B3: await using", () => {
		it("closes the connections at the end of the block", async () => {
			let closed: RedisSessions<Data> | undefined;
			{
				await using rs = new RedisSessions<Data>({ namespace, wipe: 0, cachetime: 5 });
				assert.equal(await rs.ping(), "PONG");
				closed = rs;
			}
			assert.ok(closed);
			assert.equal(internals(closed).redis.isOpen, false);
			assert.equal(internals(closed).redissub?.isOpen, false);
		});
	});

	describe("B4: readyTimeout", () => {
		it("rejects calls when there is no connection within readyTimeout", async () => {
			const rs = instance({ port: 6399, readyTimeout: 200 });
			const start = Date.now();
			const err = await rs.ping().catch((e: unknown) => e);
			assert.ok(err instanceof RedisSessionsError);
			assert.equal(err.code, "connectionTimeout");
			assert.ok(Date.now() - start < 1000, `took ${Date.now() - start} ms`);
		});
		it("without readyTimeout, calls wait (compatibility)", async () => {
			const rs = instance({ port: 6399 });
			const result = await Promise.race([
				rs.ping().then(
					() => "resolved",
					() => "rejected",
				),
				sleep(500).then(() => "waiting"),
			]);
			assert.equal(result, "waiting");
		});
		it("rejects invalid values", () => {
			assert.throws(() => new RedisSessions({ readyTimeout: -1 }), { name: "invalidValue" });
			assert.throws(() => new RedisSessions({ expireMargin: Number.NaN }), { name: "invalidValue" });
		});
	});

	describe("B5: expireMargin", () => {
		it("sets an EXPIRE of ttl + expireMargin on create, get and set", async () => {
			const rs = instance({ expireMargin: 100 });
			const app = uniqueApp();
			const { token } = await rs.create({ app, id: "u1", ip: "127.0.0.1", ttl: 30 });
			const key = `${ns}${app}:${token}`;
			const ttlCreate = await raw.ttl(key);
			assert.ok(ttlCreate > 120 && ttlCreate <= 130, `TTL after create: ${ttlCreate}`);
			await raw.expire(key, 50);
			await rs.get({ app, token });
			assert.ok((await raw.ttl(key)) > 120, "TTL after get");
			await raw.expire(key, 50);
			await rs.set({ app, token, d: { visits: 1 } });
			assert.ok((await raw.ttl(key)) > 120, "TTL after set");
		});
		it("is off by default: no EXPIRE (compatibility)", async () => {
			const rs = instance();
			const app = uniqueApp();
			const { token } = await rs.create({ app, id: "u1", ip: "127.0.0.1", ttl: 30 });
			assert.equal(await raw.ttl(`${ns}${app}:${token}`), -1);
		});
	});

	describe("B6: wipeLock", () => {
		async function expiredSession(rs: RedisSessions<Data>, app: string, id: string): Promise<string> {
			const { token } = await rs.create({ app, id, ip: "127.0.0.1" });
			const member = `${app}:${token}:${id}`;
			await raw.zAdd(`${ns}SESSIONS`, { score: 1, value: member });
			return member;
		}
		async function stillInIndex(member: string): Promise<boolean> {
			return (await raw.zScore(`${ns}SESSIONS`, member)) !== null;
		}

		it("only the instance that holds the lock wipes in an interval", async () => {
			await raw.del(`${ns}wipelock`);
			const a = instance({ wipe: 600, wipeLock: true });
			const b = instance({ wipe: 600, wipeLock: true });
			const app = uniqueApp();
			const first = await expiredSession(a, app, "u1");
			await internals(a)._wipe();
			assert.equal(await stillInIndex(first), false, "instance a wipes");
			const lockTtl = await raw.pTTL(`${ns}wipelock`);
			assert.ok(lockTtl > 590_000 && lockTtl <= 599_000, `lock PTTL ${lockTtl}`);
			const second = await expiredSession(a, app, "u2");
			await internals(b)._wipe();
			assert.equal(await stillInIndex(second), true, "instance b skips, a holds the lock");
			await raw.del(`${ns}wipelock`);
			await internals(b)._wipe();
			assert.equal(await stillInIndex(second), false, "instance b wipes after the lock is gone");
		});
		it("is off by default: each instance wipes (compatibility)", async () => {
			await raw.set(`${ns}wipelock`, "someone-else", { expiration: { type: "PX", value: 60_000 } });
			const rs = instance({ wipe: 600 });
			const member = await expiredSession(rs, uniqueApp(), "u1");
			await internals(rs)._wipe();
			assert.equal(await stillInIndex(member), false);
			await raw.del(`${ns}wipelock`);
		});
	});
});
