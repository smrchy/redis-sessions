import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { setTimeout } from "node:timers/promises";
import type { Session } from "../index";
import RedisSessions from "../index";

type data = {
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

// The tests use an own namespace. They do not touch sessions in the default namespace `rs`.
const namespace = "rstest";

// Same meaning as `should.have.keys()`: the object has all these keys (it can have more).
function assertHasKeys(obj: object | null | undefined, ...keys: string[]): void {
	assert.ok(obj, "object expected");
	for (const key of keys) {
		assert.ok(key in obj, `key "${key}" expected`);
	}
}

// Asserts that the value is a session and returns it with a narrowed type.
function assertSession(resp: Session<data> | null): Session<data> {
	assert.notEqual(resp, null, "session expected");
	return resp as Session<data>;
}

describe("Redis-Sessions Test", () => {
	let rs: RedisSessions<data>;
	let rswithcache: RedisSessions<data>;
	let rswithsmallcache: RedisSessions<data>;
	const app1 = "test";
	const app2 = "TEST";
	let token1 = "";
	let token2 = "";
	let token3 = "";
	let token4 = "";
	let token5 = "";
	const bulksessions: string[] = [];

	after(async () => {
		await rs.quit();
		await rswithcache.quit();
		await rswithsmallcache.quit();
	});

	it("get a RedisSessions instance", () => {
		rs = new RedisSessions<data>({ namespace, cachetime: 0 });
		assert.ok(rs instanceof RedisSessions);
	});
	it("get a RedisSessions instance with cache", () => {
		rswithcache = new RedisSessions<data>({ namespace, cachetime: 2 });
		assert.ok(rswithcache instanceof RedisSessions);
	});
	it("get a RedisSessions instance with a small cache", () => {
		rswithsmallcache = new RedisSessions<data>({ namespace, cachetime: 2, cachemax: 2 });
		assert.ok(rswithsmallcache instanceof RedisSessions);
	});

	describe("GET: Part 1", () => {
		it("Ping the redis server", async () => {
			assert.equal(await rs.ping(), "PONG");
		});
		it("Get a Session with invalid app format: no app supplied", async () => {
			// @ts-expect-error testing purposes
			await assert.rejects(rs.get({}), { message: "No app supplied" });
		});
		it("Get a Session with invalid app format: too short", async () => {
			// @ts-expect-error testing purposes
			await assert.rejects(rs.get({ app: "a" }), { message: "Invalid app format" });
		});
		it("Get a Session with invalid token format: no token at all", async () => {
			// @ts-expect-error testing purposes
			await assert.rejects(rs.get({ app: app1 }), { message: "No token supplied" });
		});
		it("Get a Session with invalid token format: token shorter than 64 chars", async () => {
			await assert.rejects(rs.get({ app: app1, token: "lsdkjfslkfjsldfkj" }), { message: "Invalid token format" });
		});
		it("Get a Session with invalid token format: token longer than 64 chars", async () => {
			await assert.rejects(rs.get({ app: app1, token: "0123456789012345678901234567890123456789012345678901234567890123456789" }), {
				message: "Invalid token format",
			});
		});
		it("Get a Session with invalid token format: token with invalid character", async () => {
			await assert.rejects(rs.get({ app: app1, token: "!123456789012345678901234567890123456789012345678901234567891234" }), {
				message: "Invalid token format",
			});
		});
		it("Get a Session with valid token format but token should not exist", async () => {
			const response = await rs.get({ app: app1, token: "0123456789012345678901234567890123456789012345678901234567891234" });
			assert.equal(response, null);
		});
	});

	describe("CREATE: Part 1", () => {
		it("Create a session with invalid data: no app supplied", async () => {
			// @ts-expect-error testing purposes
			await assert.rejects(rs.create({}), { message: "No app supplied" });
		});
		it("Create a session with invalid data: no id supplied", async () => {
			// @ts-expect-error testing purposes
			await assert.rejects(rs.create({ app: app1 }), { message: "No id supplied" });
		});
		it("Create a session with invalid data: no ip supplied", async () => {
			// @ts-expect-error testing purposes
			await assert.rejects(rs.create({ app: app1, id: "user1" }), { message: "No ip supplied" });
		});
		it("Create a session with invalid data: Longer than 39 chars ip supplied", async () => {
			await assert.rejects(rs.create({ app: app1, id: "user1", ip: "1234567890123456789012345678901234567890" }), { message: "Invalid ip format" });
		});
		it("Create a session with invalid data: zero length ip supplied", async () => {
			await assert.rejects(rs.create({ app: app1, id: "user1", ip: "" }), { message: "No ip supplied" });
		});
		it("Create a session with invalid data: ttl too short", async () => {
			await assert.rejects(rs.create({ app: app1, id: "user1", ip: "127.0.0.1", ttl: 4 }), { message: "ttl must be a positive integer >= 10" });
		});
		it("Create a session with valid data: should return a token", async () => {
			const resp = await rs.create({ app: app1, id: "user1", ip: "127.0.0.1", ttl: 30 });
			assertHasKeys(resp, "token");
			token1 = resp.token;
		});
		it("Activity should show 1 user", async () => {
			const resp = await rs.activity({ app: app1, deltaTime: 60 });
			assert.equal(resp.activity, 1);
		});
		it("Create another session for user1: should return a token", async () => {
			const resp = await rs.create({ app: app1, id: "user1", ip: "127.0.0.2", ttl: 30 });
			assertHasKeys(resp, "token");
		});
		it("Create yet another session for user1 with a `d` object: should return a token", async () => {
			const resp = await rs.create({
				app: app1,
				id: "user1",
				ip: "127.0.0.2",
				ttl: 30,
				// @ts-expect-error testing purposes
				d: { foo: "bar", nu: null, hi: 123, lo: -123, boo: true, boo2: false },
			});
			assertHasKeys(resp, "token");
			token4 = resp.token;
		});
		it("Create yet another session for user1 with an invalid `d` object (array value): should throw error", async () => {
			await assert.rejects(
				// @ts-expect-error testing purposes
				rs.create({ app: app1, id: "user1", ip: "2001:0000:1234:0000:0000:C1C0:ABCD:0876", ttl: 30, d: { inv: [] } }),
				{ message: "d.inv has a forbidden type. Only strings, numbers, boolean and null are allowed." },
			);
		});
		it("Create yet another session for user1 with an invalid `d` object (empty): should throw error", async () => {
			await assert.rejects(rs.create({ app: app1, id: "user1", ip: "2001:0000:1234:0000:0000:C1C0:ABCD:0876", ttl: 30, d: {} }), {
				message: "d must containt at least one key.",
			});
		});
		it("Activity should STILL show 1 user", async () => {
			const resp = await rs.activity({ app: app1, deltaTime: 60 });
			assert.equal(resp.activity, 1);
		});
		it("Create another session with valid data: should return a token", async () => {
			const resp = await rs.create({ app: app1, id: "user2", ip: "127.0.0.1", ttl: 10 });
			assertHasKeys(resp, "token");
			token2 = resp.token;
		});
		it("Activity should show 2 users", async () => {
			const resp = await rs.activity({ app: app1, deltaTime: 60 });
			assert.equal(resp.activity, 2);
		});
		it("Sessions of App should return 4 users", async () => {
			const resp = await rs.soapp({ app: app1, deltaTime: 60 });
			assert.equal(resp.sessions.length, 4);
		});
		it("Create a session with `no_resave`", async () => {
			const resp = await rs.create({ app: app1, id: "user5noresave", ip: "127.0.0.1", ttl: 10, no_resave: true });
			assertHasKeys(resp, "token");
			token5 = resp.token;
		});
		it("Wait 6s", async () => {
			await setTimeout(6000);
		});
		it("Create a session for another app with valid data: should return a token", async () => {
			const resp = await rs.create({ app: app2, id: "user1", ip: "127.0.0.1", ttl: 30 });
			assertHasKeys(resp, "token");
			token3 = resp.token;
		});
		it("Activity should show 1 user", async () => {
			const resp = await rs.activity({ app: app2, deltaTime: 60 });
			assert.equal(resp.activity, 1);
		});
		it("Create 1000 sessions for app2: succeed", async () => {
			const promises = [];
			for (let i = 0; i < 1000; i++) {
				promises.push(rs.create({ app: app2, id: `bulkuser_${i}`, ip: "127.0.0.1" }));
			}
			const response = await Promise.all(promises);
			for (const resp of response) {
				assertHasKeys(resp, "token");
				bulksessions.push(resp.token);
			}
		});
		it("Activity should show 1001 user", async () => {
			const resp = await rs.activity({ app: app2, deltaTime: 60 });
			assert.equal(resp.activity, 1001);
		});
		it("Get 1000 sessions for app2: succeed", async () => {
			const response = await Promise.all(bulksessions.map((token) => rs.get({ app: app2, token })));
			assert.equal(response.length, 1000);
			for (const [j, resp] of response.entries()) {
				const session = assertSession(resp);
				assertHasKeys(session, "id", "r", "w", "ttl", "idle", "ip");
				assert.equal(session.id, `bulkuser_${j}`);
			}
		});
		it("Create a session for bulkuser_999 with valid data: should return a token", async () => {
			const resp = await rs.create({ app: app2, id: "bulkuser_999", ip: "127.0.0.2", ttl: 30 });
			assertHasKeys(resp, "token");
		});
		it("Check if we have 2 sessions for bulkuser_999", async () => {
			const resp = await rs.soid({ app: app2, id: "bulkuser_999" });
			assert.equal(resp.sessions.length, 2);
			assert.equal(resp.sessions[0].id, "bulkuser_999");
		});
		it("Remove those 2 sessions for bulkuser_999", async () => {
			const resp = await rs.killsoid({ app: app2, id: "bulkuser_999" });
			assert.equal(resp.kill, 2);
		});
		it("Check if we have still have sessions for bulkuser_999: should return 0", async () => {
			const resp = await rs.killsoid({ app: app2, id: "bulkuser_999" });
			assert.equal(resp.kill, 0);
		});
		it("Create a session with utf8 (딸기 필드 영원히) chars for the id: should return a token", async () => {
			const resp = await rs.create({ app: app1, id: "딸기 필드 영원히", ip: "127.0.0.1", ttl: 30 });
			const session = assertSession(await rs.get({ app: app1, token: resp.token }));
			assert.equal(session.id, "딸기 필드 영원히");
		});
		it("Create a session with email for the id: should return a token", async () => {
			const resp = await rs.create({ app: app1, id: "abcde1-284h1ah37@someDomain-with-dash.co.uk", ip: "127.0.0.1", ttl: 30 });
			const session = assertSession(await rs.get({ app: app1, token: resp.token }));
			assert.equal(session.id, "abcde1-284h1ah37@someDomain-with-dash.co.uk");
		});
	});

	describe("GET: Part 2", () => {
		it("Get the Session for token1: should work", async () => {
			const session = assertSession(await rs.get({ app: app1, token: token1 }));
			assertHasKeys(session, "id", "r", "w", "ttl", "idle", "ip");
			assert.equal(session.id, "user1");
			assert.equal(session.ttl, 30);
		});
		it("Get the Session for token1 again: should work", async () => {
			const session = assertSession(await rs.get({ app: app1, token: token1 }));
			assertHasKeys(session, "id", "r", "w", "ttl", "idle", "ip");
			assert.equal(session.id, "user1");
			assert.equal(session.ttl, 30);
			assert.equal(session.r, 2);
		});
		it("Get the Session for token5: should have `no_resave` parameter set.", async () => {
			const session = assertSession(await rs.get({ app: app1, token: token5 }));
			assertHasKeys(session, "id", "r", "w", "ttl", "idle", "ip", "no_resave");
			assert.equal(session.id, "user5noresave");
			assert.ok(session.ttl < 5, `ttl ${session.ttl} should be below 5`);
			assert.ok(session.idle > 4, `idle ${session.idle} should be above 4`);
			assert.equal(session.r, 1);
			assert.equal(session.no_resave, true);
		});
		it("Wait 6s", async () => {
			await setTimeout(6000);
		});
		it("Get the Session for token2: Should be gone", async () => {
			assert.equal(await rs.get({ app: app1, token: token2 }), null);
		});
		it("Get the Session for token5: should no longer be there", async () => {
			assert.equal(await rs.get({ app: app1, token: token5 }), null);
		});
		it("Sessions of App should return 5 users", async () => {
			const resp = await rs.soapp({ app: app1, deltaTime: 60 });
			assert.equal(resp.sessions.length, 5);
		});
		it("Kill the Session for token1: should work", async () => {
			const resp = await rs.kill({ app: app1, token: token1 });
			assert.equal(resp.kill, 1);
		});
		it("Get the Session for token1: should fail", async () => {
			assert.equal(await rs.get({ app: app1, token: token1 }), null);
		});
		it("Activity for app1 should show 5 users still", async () => {
			const resp = await rs.activity({ app: app1, deltaTime: 60 });
			assert.equal(resp.activity, 5);
		});
		it("Get the Session for token4", async () => {
			const session = assertSession(await rs.get({ app: app1, token: token4 }));
			assertHasKeys(session, "id", "r", "w", "ttl", "idle", "ip", "d");
			assert.equal(session.id, "user1");
			assert.equal(session.ttl, 30);
			assert.deepEqual(session.d, { foo: "bar", hi: 123, lo: -123, boo: true, boo2: false });
		});
	});

	describe("SET", () => {
		it("Set some params for token1 with no d: should fail", async () => {
			// @ts-expect-error testing purposes
			await assert.rejects(rs.set({ app: app1, token: token1 }), { message: "No d supplied" });
		});
		it("Set some params for token1 with d being an array", async () => {
			// @ts-expect-error testing purposes
			await assert.rejects(rs.set({ app: app1, token: token1, d: [12, "bla"] }), { message: "d must be an object" });
		});
		it("Set some params for token1 with d being a string: should fail", async () => {
			// @ts-expect-error testing purposes
			await assert.rejects(rs.set({ app: app1, token: token1, d: "someString" }), { message: "d must be an object" });
		});
		it("Set some params for token1 with forbidden type (array): should fail", async () => {
			// @ts-expect-error testing purposes
			await assert.rejects(rs.set({ app: app1, token: token1, d: { arr: [1, 2, 3] } }), {
				message: "d.arr has a forbidden type. Only strings, numbers, boolean and null are allowed.",
			});
		});
		it("Set some params for token1 with forbidden type (object): should fail", async () => {
			// @ts-expect-error testing purposes
			await assert.rejects(rs.set({ app: app1, token: token1, d: { obj: { bla: 1 } } }), {
				message: "d.obj has a forbidden type. Only strings, numbers, boolean and null are allowed.",
			});
		});
		it("Set some params for token1 with an empty object: should fail", async () => {
			await assert.rejects(rs.set({ app: app1, token: token1, d: {} }), { message: "d must containt at least one key." });
		});
		it("Set some params for token1: should fail as token1 was killed", async () => {
			assert.equal(await rs.set({ app: app1, token: token1, d: { str: "haha" } }), null);
		});
		it("Set some params for token3: should work", async () => {
			const session = assertSession(await rs.set({ app: app2, token: token3, d: { hi: "ho", count: 120, premium: true, nix: null } }));
			assert.equal(session.id, "user1");
		});
		it("Get the session for token3: should work and contain new values", async () => {
			const session = assertSession(await rs.get({ app: app2, token: token3 }));
			assert.deepEqual(session.d, { hi: "ho", count: 120, premium: true });
		});
		it("Remove a param from token3: should work", async () => {
			const session = assertSession(await rs.set({ app: app2, token: token3, d: { hi: null } }));
			assert.equal(session.id, "user1");
			assert.deepEqual(session.d, { count: 120, premium: true });
		});
		it("Get the session for token3: should work and contain modified values", async () => {
			const session = assertSession(await rs.get({ app: app2, token: token3 }));
			assert.deepEqual(session.d, { count: 120, premium: true });
		});
		it("Remove all remaining params from token3: should work", async () => {
			const session = assertSession(await rs.set({ app: app2, token: token3, d: { count: null, premium: null } }));
			assert.equal(session.id, "user1");
			assert.ok(!("d" in session), "no d key expected");
		});
		it("Get the session for token3: should work and not contain the d key", async () => {
			const session = assertSession(await rs.get({ app: app2, token: token3 }));
			assert.ok(!("d" in session), "no d key expected");
		});
		it("Remove all remaining params from token3 again: should work", async () => {
			const session = assertSession(await rs.set({ app: app2, token: token3, d: { count: null, premium: null } }));
			assert.equal(session.id, "user1");
			assert.ok(!("d" in session), "no d key expected");
		});
		it("Get the session for token3 again: should work and not contain the d key", async () => {
			const session = assertSession(await rs.get({ app: app2, token: token3 }));
			assert.ok(!("d" in session), "no d key expected");
		});
		it("Set some params for token3 again: should work", async () => {
			const session = assertSession(await rs.set({ app: app2, token: token3, d: { a: "sometext", b: 20, c: true, d: false } }));
			assert.equal(session.id, "user1");
			assert.deepEqual(session.d, { a: "sometext", b: 20, c: true, d: false });
		});
		it("Modify some params for token3: should work", async () => {
			const session = assertSession(await rs.set({ app: app2, token: token3, d: { a: false, b: "some_text", c: 20, d: true, e: 20.212 } }));
			assert.equal(session.id, "user1");
			assert.deepEqual(session.d, { a: false, b: "some_text", c: 20, d: true, e: 20.212 });
		});
		it("Get the params for token3: should work", async () => {
			const session = assertSession(await rs.get({ app: app2, token: token3 }));
			assert.equal(session.id, "user1");
			assert.deepEqual(session.d, { a: false, b: "some_text", c: 20, d: true, e: 20.212 });
		});
	});

	describe("CACHE", () => {
		it("Get token3: should work", async () => {
			const session = assertSession(await rswithcache.get({ app: app2, token: token3 }));
			assert.equal(session.r, 6);
		});
		it("Get token3: should work, but from cache", async () => {
			const session = assertSession(await rswithcache.get({ app: app2, token: token3 }));
			assert.equal(session.r, 6);
		});
		it("Wait 2.1s", async () => {
			await setTimeout(2100);
		});
		it("Get token3: should work, not from cache", async () => {
			const session = assertSession(await rswithcache.get({ app: app2, token: token3 }));
			assert.equal(session.r, 7);
		});
		it("Modify the params for token3: should work, should flush cache", async () => {
			const session = assertSession(await rswithcache.set({ app: app2, token: token3, d: { a: null, b: "some_text2", c: 30, d: false, e: 20.5 } }));
			assert.deepEqual(session.d, { b: "some_text2", c: 30, d: false, e: 20.5 });
			// Give the cache invalidation message a short time to arrive.
			await setTimeout(20);
		});
		it("Get token3 after set: should work, not from cache", async () => {
			const session = assertSession(await rswithcache.get({ app: app2, token: token3 }));
			assert.equal(session.r, 8);
			assert.equal(session.d?.c, 30);
		});
		it("Get token3 after set: should work, from cache", async () => {
			const session = assertSession(await rswithcache.get({ app: app2, token: token3 }));
			assert.equal(session.r, 8);
			assert.equal(session.d?.c, 30);
		});

		// Gets the first 500 bulk sessions through the cache instance and checks the read counter.
		async function get500(expectedReads: number): Promise<void> {
			const response = await Promise.all(bulksessions.slice(0, 500).map((token) => rswithcache.get({ app: app2, token })));
			assert.equal(response.length, 500);
			for (const [k, resp] of response.entries()) {
				const session = assertSession(resp);
				assertHasKeys(session, "id", "r", "w", "ttl", "idle", "ip");
				assert.equal(session.r, expectedReads);
				assert.equal(session.id, `bulkuser_${k}`);
			}
		}

		it("Get 500 sessions for app2: succeed (cache is empty)", async () => {
			await get500(2);
		});
		it("Get 500 sessions for app2: succeed (from cache)", async () => {
			await get500(2);
		});
		it("Get 500 sessions for app2 again: succeed (from cache)", async () => {
			await get500(2);
		});
		it("Wait 1.5s", async () => {
			await setTimeout(1500);
		});
		it("Get 500 sessions for app2 a third time: succeed (from cache)", async () => {
			await get500(2);
		});
		it("Wait 2s", async () => {
			await setTimeout(2000);
		});
		it("Get 500 sessions for app2: succeed (NOT from cache)", async () => {
			await get500(3);
		});
		// Tests for cache size
		it("Get 3 sessions for app2: succeed", async () => {
			const response = await Promise.all(bulksessions.slice(0, 3).map((token) => rswithsmallcache.get({ app: app2, token })));
			for (const resp of response) {
				const session = assertSession(resp);
				assertHasKeys(session, "id", "r", "w", "ttl", "idle", "ip");
				assert.equal(session.r, 4);
			}
		});
		it("Get first sessions for app2: succeed (not from cache)", async () => {
			const session = assertSession(await rswithsmallcache.get({ app: app2, token: bulksessions[0] }));
			assertHasKeys(session, "id", "r", "w", "ttl", "idle", "ip");
			assert.equal(session.r, 5);
		});
	});

	describe("CLEANUP", () => {
		it("Remove all sessions from app1", async () => {
			const resp = await rs.killall({ app: app1 });
			assert.equal(typeof resp.kill, "number");
		});
		it("Remove all sessions from app2", async () => {
			const resp = await rs.killall({ app: app2 });
			assert.equal(typeof resp.kill, "number");
		});
	});
});
