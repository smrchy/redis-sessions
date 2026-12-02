// API tests. Each test creates its own data in its own app, so the tests do not depend on each other or on their order.
// Time-dependent tests use the test clock (no real waits).

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Session } from "../src/index";
import RedisSessions from "../src/index";
import type { TestClock } from "./helpers";
import { deleteNamespace, installClock, rawClient, uniqueApp } from "./helpers";

type Data = {
	foo?: string;
	hi?: number | string;
	lo?: number;
	boo?: boolean;
	boo2?: boolean;
	str?: string;
	count?: number;
	premium?: boolean;
	nix?: string;
	a?: string | boolean;
	b?: number | string;
	c?: boolean | number;
	d?: boolean | number;
	e?: number;
};

const namespace = "rstest";
const TOKEN_64 = "0123456789012345678901234567890123456789012345678901234567891234";

// Same meaning as `should.have.keys()` of the old tests: the object has all these keys (it can have more).
function assertHasKeys(obj: object | null | undefined, ...keys: string[]): void {
	assert.ok(obj, "object expected");
	for (const key of keys) {
		assert.ok(key in obj, `key "${key}" expected`);
	}
}

// Asserts that the value is a session and returns it with a narrowed type.
function assertSession(resp: Session<Data> | null): Session<Data> {
	assert.notEqual(resp, null, "session expected");
	return resp as Session<Data>;
}

describe("redis-sessions API", () => {
	const raw = rawClient();
	let clock: TestClock;
	let rs: RedisSessions<Data>;
	let rsCache: RedisSessions<Data>;
	let rsSmallCache: RedisSessions<Data>;

	before(async () => {
		await raw.connect();
		await deleteNamespace(raw, namespace);
		clock = installClock();
		rs = new RedisSessions<Data>({ namespace, wipe: 0 });
		rsCache = new RedisSessions<Data>({ namespace, wipe: 0, cachetime: 2 });
		rsSmallCache = new RedisSessions<Data>({ namespace, wipe: 0, cachetime: 2, cachemax: 2 });
	});

	after(async () => {
		await rs.quit();
		await rsCache.quit();
		await rsSmallCache.quit();
		clock.uninstall();
		await deleteNamespace(raw, namespace);
		await raw.close();
	});

	describe("validation", () => {
		const app = "test";

		it("ping returns PONG", async () => {
			assert.equal(await rs.ping(), "PONG");
		});
		it("get: no app supplied", async () => {
			// @ts-expect-error testing purposes
			await assert.rejects(rs.get({}), { message: "No app supplied" });
		});
		it("get: app too short", async () => {
			// @ts-expect-error testing purposes
			await assert.rejects(rs.get({ app: "a" }), { message: "Invalid app format" });
		});
		it("get: no token supplied", async () => {
			// @ts-expect-error testing purposes
			await assert.rejects(rs.get({ app }), { message: "No token supplied" });
		});
		it("get: token shorter than 64 chars", async () => {
			await assert.rejects(rs.get({ app, token: "lsdkjfslkfjsldfkj" }), { message: "Invalid token format" });
		});
		it("get: token longer than 64 chars", async () => {
			await assert.rejects(rs.get({ app, token: `${TOKEN_64}456789` }), { message: "Invalid token format" });
		});
		it("get: token with invalid character", async () => {
			await assert.rejects(rs.get({ app, token: `!${TOKEN_64.slice(1)}` }), { message: "Invalid token format" });
		});
		it("get: valid token format but unknown token returns null", async () => {
			assert.equal(await rs.get({ app, token: TOKEN_64 }), null);
		});
		it("create: no app supplied", async () => {
			// @ts-expect-error testing purposes
			await assert.rejects(rs.create({}), { message: "No app supplied" });
		});
		it("create: no id supplied", async () => {
			// @ts-expect-error testing purposes
			await assert.rejects(rs.create({ app }), { message: "No id supplied" });
		});
		it("create: no ip supplied", async () => {
			// @ts-expect-error testing purposes
			await assert.rejects(rs.create({ app, id: "user1" }), { message: "No ip supplied" });
		});
		it("create: ip longer than 39 chars", async () => {
			await assert.rejects(rs.create({ app, id: "user1", ip: "1234567890123456789012345678901234567890" }), { message: "Invalid ip format" });
		});
		it("create: zero length ip", async () => {
			await assert.rejects(rs.create({ app, id: "user1", ip: "" }), { message: "No ip supplied" });
		});
		it("create: ttl too short", async () => {
			await assert.rejects(rs.create({ app, id: "user1", ip: "127.0.0.1", ttl: 4 }), { message: "ttl must be a positive integer >= 10" });
		});
		it("create: d with an array value", async () => {
			await assert.rejects(
				// @ts-expect-error testing purposes
				rs.create({ app, id: "user1", ip: "2001:0000:1234:0000:0000:C1C0:ABCD:0876", ttl: 30, d: { inv: [] } }),
				{ message: "d.inv has a forbidden type. Only strings, numbers, boolean and null are allowed." },
			);
		});
		it("create: empty d", async () => {
			await assert.rejects(rs.create({ app, id: "user1", ip: "2001:0000:1234:0000:0000:C1C0:ABCD:0876", ttl: 30, d: {} }), {
				message: "d must containt at least one key.",
			});
		});
		it("set: no d supplied", async () => {
			// @ts-expect-error testing purposes
			await assert.rejects(rs.set({ app, token: TOKEN_64 }), { message: "No d supplied" });
		});
		it("set: d is an array", async () => {
			// @ts-expect-error testing purposes
			await assert.rejects(rs.set({ app, token: TOKEN_64, d: [12, "bla"] }), { message: "d must be an object" });
		});
		it("set: d is a string", async () => {
			// @ts-expect-error testing purposes
			await assert.rejects(rs.set({ app, token: TOKEN_64, d: "someString" }), { message: "d must be an object" });
		});
		it("set: d with an array value", async () => {
			// @ts-expect-error testing purposes
			await assert.rejects(rs.set({ app, token: TOKEN_64, d: { arr: [1, 2, 3] } }), {
				message: "d.arr has a forbidden type. Only strings, numbers, boolean and null are allowed.",
			});
		});
		it("set: d with an object value", async () => {
			// @ts-expect-error testing purposes
			await assert.rejects(rs.set({ app, token: TOKEN_64, d: { obj: { bla: 1 } } }), {
				message: "d.obj has a forbidden type. Only strings, numbers, boolean and null are allowed.",
			});
		});
		it("set: empty d", async () => {
			await assert.rejects(rs.set({ app, token: TOKEN_64, d: {} }), { message: "d must containt at least one key." });
		});
	});

	describe("create and get", () => {
		it("create returns a token, get returns the session, a second get increments r", async () => {
			const app = uniqueApp();
			const resp = await rs.create({ app, id: "user1", ip: "127.0.0.1", ttl: 30 });
			assertHasKeys(resp, "token");
			assert.equal(resp.token.length, 64);
			const first = assertSession(await rs.get({ app, token: resp.token }));
			assertHasKeys(first, "id", "r", "w", "ttl", "idle", "ip");
			assert.equal(first.id, "user1");
			assert.equal(first.ttl, 30);
			assert.equal(first.ip, "127.0.0.1");
			assert.equal(first.r, 1);
			const second = assertSession(await rs.get({ app, token: resp.token }));
			assert.equal(second.r, 2);
		});
		it("create with d: null values are not stored", async () => {
			const app = uniqueApp();
			const { token } = await rs.create({
				app,
				id: "user1",
				ip: "127.0.0.2",
				ttl: 30,
				// @ts-expect-error testing purposes
				d: { foo: "bar", nu: null, hi: 123, lo: -123, boo: true, boo2: false },
			});
			const session = assertSession(await rs.get({ app, token }));
			assertHasKeys(session, "id", "r", "w", "ttl", "idle", "ip", "d");
			assert.deepEqual(session.d, { foo: "bar", hi: 123, lo: -123, boo: true, boo2: false });
		});
		it("create a session with utf8 (딸기 필드 영원히) chars for the id", async () => {
			const app = uniqueApp();
			const { token } = await rs.create({ app, id: "딸기 필드 영원히", ip: "127.0.0.1", ttl: 30 });
			assert.equal(assertSession(await rs.get({ app, token })).id, "딸기 필드 영원히");
		});
		it("create a session with an email address as id", async () => {
			const app = uniqueApp();
			const { token } = await rs.create({ app, id: "abcde1-284h1ah37@someDomain-with-dash.co.uk", ip: "127.0.0.1", ttl: 30 });
			assert.equal(assertSession(await rs.get({ app, token })).id, "abcde1-284h1ah37@someDomain-with-dash.co.uk");
		});
		it("1000 sessions: create, activity, get", async () => {
			const app = uniqueApp("bulk");
			const created = await Promise.all(Array.from({ length: 1000 }, (_, i) => rs.create({ app, id: `bulkuser_${i}`, ip: "127.0.0.1" })));
			assert.equal((await rs.activity({ app, deltaTime: 60 })).activity, 1000);
			const sessions = await Promise.all(created.map(({ token }) => rs.get({ app, token })));
			for (const [i, resp] of sessions.entries()) {
				const session = assertSession(resp);
				assertHasKeys(session, "id", "r", "w", "ttl", "idle", "ip");
				assert.equal(session.id, `bulkuser_${i}`);
			}
		});
	});

	describe("activity, soapp, soid, killsoid", () => {
		it("activity counts unique users, soapp counts sessions", async () => {
			const app = uniqueApp();
			await rs.create({ app, id: "user1", ip: "127.0.0.1", ttl: 30 });
			assert.equal((await rs.activity({ app, deltaTime: 60 })).activity, 1);
			await rs.create({ app, id: "user1", ip: "127.0.0.2", ttl: 30 });
			await rs.create({ app, id: "user1", ip: "127.0.0.2", ttl: 30, d: { foo: "bar" } });
			assert.equal((await rs.activity({ app, deltaTime: 60 })).activity, 1);
			await rs.create({ app, id: "user2", ip: "127.0.0.1", ttl: 10 });
			assert.equal((await rs.activity({ app, deltaTime: 60 })).activity, 2);
			const soapp = await rs.soapp({ app, deltaTime: 60 });
			assert.equal(soapp.sessions.length, 4);
		});
		it("activity is per app", async () => {
			const app1 = uniqueApp();
			const app2 = uniqueApp();
			await rs.create({ app: app1, id: "user1", ip: "127.0.0.1" });
			await rs.create({ app: app1, id: "user2", ip: "127.0.0.1" });
			await rs.create({ app: app2, id: "user1", ip: "127.0.0.1" });
			assert.equal((await rs.activity({ app: app2, deltaTime: 60 })).activity, 1);
		});
		it("soid returns all sessions of an id, killsoid kills them", async () => {
			const app = uniqueApp();
			await rs.create({ app, id: "bulkuser_999", ip: "127.0.0.1" });
			await rs.create({ app, id: "bulkuser_999", ip: "127.0.0.2", ttl: 30 });
			await rs.create({ app, id: "other", ip: "127.0.0.2" });
			const soid = await rs.soid({ app, id: "bulkuser_999" });
			assert.equal(soid.sessions.length, 2);
			assert.equal(soid.sessions[0]?.id, "bulkuser_999");
			assert.equal((await rs.killsoid({ app, id: "bulkuser_999" })).kill, 2);
			assert.equal((await rs.killsoid({ app, id: "bulkuser_999" })).kill, 0);
			assert.equal((await rs.soid({ app, id: "other" })).sessions.length, 1);
		});
	});

	describe("expiry", () => {
		it("a session expires after ttl seconds without access", async () => {
			const app = uniqueApp();
			const short = await rs.create({ app, id: "user2", ip: "127.0.0.1", ttl: 10 });
			const long = await rs.create({ app, id: "user1", ip: "127.0.0.1", ttl: 30 });
			await clock.advance(12);
			assert.equal(await rs.get({ app, token: short.token }), null);
			assert.equal(assertSession(await rs.get({ app, token: long.token })).idle, 12);
		});
		it("a no_resave session is not extended on access", async () => {
			const app = uniqueApp();
			const { token } = await rs.create({ app, id: "user5noresave", ip: "127.0.0.1", ttl: 10, no_resave: true });
			await clock.advance(6);
			const session = assertSession(await rs.get({ app, token }));
			assertHasKeys(session, "id", "r", "w", "ttl", "idle", "ip", "no_resave");
			assert.equal(session.id, "user5noresave");
			assert.ok(session.ttl < 5, `ttl ${session.ttl} should be below 5`);
			assert.ok(session.idle > 4, `idle ${session.idle} should be above 4`);
			assert.equal(session.r, 1);
			assert.equal(session.no_resave, true);
			await clock.advance(6);
			assert.equal(await rs.get({ app, token }), null);
		});
		it("soapp does not return expired sessions", async () => {
			const app = uniqueApp();
			await rs.create({ app, id: "user1", ip: "127.0.0.1", ttl: 30 });
			await rs.create({ app, id: "user1", ip: "127.0.0.1", ttl: 30 });
			await rs.create({ app, id: "user2", ip: "127.0.0.1", ttl: 10 });
			await rs.create({ app, id: "user3", ip: "127.0.0.1", ttl: 10, no_resave: true });
			await clock.advance(12);
			assert.equal((await rs.soapp({ app, deltaTime: 60 })).sessions.length, 2);
		});
		it("activity counts users that were active in the time window, also when their session is expired or killed", async () => {
			const app = uniqueApp();
			const a = await rs.create({ app, id: "user1", ip: "127.0.0.1", ttl: 30 });
			await rs.create({ app, id: "user1", ip: "127.0.0.1", ttl: 30 });
			await rs.create({ app, id: "user2", ip: "127.0.0.1", ttl: 10 });
			await clock.advance(12);
			assert.equal((await rs.kill({ app, token: a.token })).kill, 1);
			assert.equal((await rs.activity({ app, deltaTime: 60 })).activity, 2);
		});
	});

	describe("kill", () => {
		it("kill removes the session", async () => {
			const app = uniqueApp();
			const { token } = await rs.create({ app, id: "user1", ip: "127.0.0.1", ttl: 30 });
			assert.deepEqual(await rs.kill({ app, token }), { kill: 1 });
			assert.equal(await rs.get({ app, token }), null);
			assert.deepEqual(await rs.kill({ app, token }), { kill: 0 });
		});
		it("set on a killed session returns null", async () => {
			const app = uniqueApp();
			const { token } = await rs.create({ app, id: "user1", ip: "127.0.0.1", ttl: 30 });
			await rs.kill({ app, token });
			assert.equal(await rs.set({ app, token, d: { str: "haha" } }), null);
		});
		it("killall kills all sessions of an app", async () => {
			const app = uniqueApp();
			const other = uniqueApp();
			const tokens = await Promise.all([1, 2, 3].map((i) => rs.create({ app, id: `user${i}`, ip: "127.0.0.1" })));
			const keep = await rs.create({ app: other, id: "user1", ip: "127.0.0.1" });
			assert.deepEqual(await rs.killall({ app }), { kill: 3 });
			for (const { token } of tokens) {
				assert.equal(await rs.get({ app, token }), null);
			}
			assert.notEqual(await rs.get({ app: other, token: keep.token }), null);
			assert.deepEqual(await rs.killall({ app }), { kill: 0 });
		});
	});

	describe("set", () => {
		it("set, change and delete keys of d", async () => {
			const app = uniqueApp();
			const { token } = await rs.create({ app, id: "user1", ip: "127.0.0.1", ttl: 30 });

			const s1 = assertSession(await rs.set({ app, token, d: { hi: "ho", count: 120, premium: true, nix: null } }));
			assert.equal(s1.id, "user1");
			assert.deepEqual(assertSession(await rs.get({ app, token })).d, { hi: "ho", count: 120, premium: true });

			const s2 = assertSession(await rs.set({ app, token, d: { hi: null } }));
			assert.deepEqual(s2.d, { count: 120, premium: true });
			assert.deepEqual(assertSession(await rs.get({ app, token })).d, { count: 120, premium: true });

			const s3 = assertSession(await rs.set({ app, token, d: { count: null, premium: null } }));
			assert.ok(!("d" in s3), "no d key expected");
			assert.ok(!("d" in assertSession(await rs.get({ app, token }))), "no d key expected");

			const s4 = assertSession(await rs.set({ app, token, d: { count: null, premium: null } }));
			assert.ok(!("d" in s4), "no d key expected");
			assert.ok(!("d" in assertSession(await rs.get({ app, token }))), "no d key expected");
		});
		it("set values of all types, then change their types", async () => {
			const app = uniqueApp();
			const { token } = await rs.create({ app, id: "user1", ip: "127.0.0.1", ttl: 30 });
			const s1 = assertSession(await rs.set({ app, token, d: { a: "sometext", b: 20, c: true, d: false } }));
			assert.deepEqual(s1.d, { a: "sometext", b: 20, c: true, d: false });
			const s2 = assertSession(await rs.set({ app, token, d: { a: false, b: "some_text", c: 20, d: true, e: 20.212 } }));
			assert.deepEqual(s2.d, { a: false, b: "some_text", c: 20, d: true, e: 20.212 });
			assert.deepEqual(assertSession(await rs.get({ app, token })).d, { a: false, b: "some_text", c: 20, d: true, e: 20.212 });
		});
		it("set increments w and keeps keys that are not given", async () => {
			const app = uniqueApp();
			const { token } = await rs.create({ app, id: "user1", ip: "127.0.0.1", d: { foo: "bar" } });
			const s1 = assertSession(await rs.set({ app, token, d: { count: 1 } }));
			assert.equal(s1.w, 2);
			assert.deepEqual(s1.d, { foo: "bar", count: 1 });
		});
	});

	describe("cache", () => {
		it("get uses the cache until cachetime, set removes the session from the cache", async () => {
			const app = uniqueApp();
			const { token } = await rs.create({ app, id: "user1", ip: "127.0.0.1", ttl: 30, d: { c: 10 } });
			assert.equal(assertSession(await rsCache.get({ app, token })).r, 1);
			// From the cache: r does not change
			assert.equal(assertSession(await rsCache.get({ app, token })).r, 1);
			await clock.advance(2.1);
			// Not from the cache
			assert.equal(assertSession(await rsCache.get({ app, token })).r, 2);
			const changed = assertSession(await rsCache.set({ app, token, d: { a: null, b: "some_text2", c: 30, d: false, e: 20.5 } }));
			assert.deepEqual(changed.d, { b: "some_text2", c: 30, d: false, e: 20.5 });
			// Give the cache invalidation message a short time to arrive (real I/O)
			await sleep(20);
			const afterSet = assertSession(await rsCache.get({ app, token }));
			assert.equal(afterSet.r, 3);
			assert.equal(afterSet.d?.c, 30);
			const cached = assertSession(await rsCache.get({ app, token }));
			assert.equal(cached.r, 3);
			assert.equal(cached.d?.c, 30);
		});
		it("500 sessions: from the cache until cachetime, then from Redis", async () => {
			const app = uniqueApp("bulk");
			const created = await Promise.all(Array.from({ length: 500 }, (_, i) => rs.create({ app, id: `bulkuser_${i}`, ip: "127.0.0.1" })));
			const getAll = async (expectedReads: number): Promise<void> => {
				const sessions = await Promise.all(created.map(({ token }) => rsCache.get({ app, token })));
				for (const [i, resp] of sessions.entries()) {
					const session = assertSession(resp);
					assertHasKeys(session, "id", "r", "w", "ttl", "idle", "ip");
					assert.equal(session.id, `bulkuser_${i}`);
					assert.equal(session.r, expectedReads);
				}
			};
			await getAll(1); // cache is empty
			await getAll(1); // from the cache
			await getAll(1); // from the cache
			await clock.advance(1.5);
			await getAll(1); // still from the cache
			await clock.advance(2);
			await getAll(2); // cache time is over
		});
		it("cachemax limits the number of cached sessions", async () => {
			const app = uniqueApp();
			const created = await Promise.all([1, 2, 3].map((i) => rs.create({ app, id: `user${i}`, ip: "127.0.0.1" })));
			const first = created[0]?.token ?? "";
			for (const { token } of created) {
				const session = assertSession(await rsSmallCache.get({ app, token }));
				assertHasKeys(session, "id", "r", "w", "ttl", "idle", "ip");
				assert.equal(session.r, 1);
			}
			// The first session was removed from the cache (max. 2 entries)
			assert.equal(assertSession(await rsSmallCache.get({ app, token: first })).r, 2);
		});
	});
});
