// Regression tests for the findings of the code review (_docs/ai/20261202_code review.md).
// Tests named "compatibility" (and the token format test) check that the behavior of 4.0.0 stays the same.
// All other tests check behavior that was wrong in 4.0.0.

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { setTimeout } from "node:timers/promises";
import { createClient } from "redis";
import RedisSessions, { RedisSessionsError } from "../src/index";
import { createToken } from "../src/session";

type Data = Record<string, string | number | boolean>;

// Access to private members for white-box checks
type Internals = {
	_wipe: () => Promise<void>;
	redis: { multi: (...args: unknown[]) => unknown; isOpen: boolean; options?: { socket?: { host?: string; port?: number } } };
	redissub: { isOpen: boolean } | null;
	cache: { getRemainingTTL: (key: string) => number; has: (key: string) => boolean; size: number } | null;
	wiperInterval: { hasRef: () => boolean } | null;
};
function internals(rs: RedisSessions<Data>): Internals {
	return rs as unknown as Internals;
}

const namespace = "rstestfix";
const app = "fixes";
const ns = `${namespace}:`;

describe("Code review fixes", () => {
	const raw = createClient();
	const instances: RedisSessions<Data>[] = [];
	function instance(options: ConstructorParameters<typeof RedisSessions>[0] = {}): RedisSessions<Data> {
		const rs = new RedisSessions<Data>({ namespace, wipe: 0, ...options });
		instances.push(rs);
		return rs;
	}

	async function deleteTestKeys(): Promise<void> {
		const keys: string[] = [];
		for await (const batch of raw.scanIterator({ MATCH: `${namespace}:*` })) {
			keys.push(...batch);
		}
		if (keys.length > 0) {
			await raw.del(keys);
		}
	}

	before(async () => {
		await raw.connect();
		await deleteTestKeys();
	});

	after(async () => {
		for (const rs of instances) {
			await rs.quit();
		}
		await deleteTestKeys();
		await raw.close();
	});

	describe("C1: Redis connection errors", () => {
		it("does not stop the process when Redis can not be reached and no listener is attached", async () => {
			const rs = instance({ port: 6399 });
			await setTimeout(300);
			// The process is still alive here. quit() must not wait for a connection that never comes.
			await rs.quit();
		});
		it("gives connection errors to the `error` listeners", async () => {
			const rs = instance({ port: 6399 });
			const errors: Error[] = [];
			rs.on("error", (err: Error) => errors.push(err));
			await setTimeout(300);
			assert.ok(errors.length > 0, "error events expected");
			await rs.quit();
		});
		it("rejects calls that wait for the connection when quit() is called", async () => {
			const rs = instance({ port: 6399 });
			const pending = rs.ping();
			await setTimeout(100);
			await rs.quit();
			await assert.rejects(pending, { message: "The client is closed" });
		});
	});

	describe("C2: tokens", () => {
		it("keeps the token format: 55 chars, Z, time in base 36 (64 chars)", () => {
			const tokens = new Set<string>();
			for (let i = 0; i < 1000; i++) {
				const token = createToken();
				assert.match(token, /^[A-Ya-z\d]{55}Z[\da-z]{8}$/);
				tokens.add(token);
			}
			assert.equal(tokens.size, 1000);
		});
	});

	describe("H1: id validation", () => {
		it("rejects an id with a line break fast (no ReDoS)", async () => {
			const rs = instance();
			const start = Date.now();
			await assert.rejects(rs.create({ app, id: `${"a".repeat(40)}\n`, ip: "127.0.0.1" }), { message: "Invalid id format" });
			assert.ok(Date.now() - start < 100, `took ${Date.now() - start} ms`);
		});
		it("still accepts long ids (compatibility: the old regex did not limit the length)", async () => {
			const rs = instance();
			const { token } = await rs.create({ app, id: "x".repeat(300), ip: "127.0.0.1" });
			const session = await rs.get({ app, token });
			assert.equal(session?.id, "x".repeat(300));
		});
	});

	describe("H3: ids with ':'", () => {
		it("killall removes all keys of an id with ':'", async () => {
			const rs = instance();
			await rs.create({ app, id: "tenant:42", ip: "127.0.0.1" });
			await rs.killall({ app });
			assert.equal(await raw.exists(`${ns}${app}:us:tenant:42`), 0);
			assert.deepEqual(await raw.zRange(`${ns}${app}:_users`, 0, -1), []);
			assert.equal(await raw.zCard(`${ns}SESSIONS`), 0);
		});
		it("the wiper removes an expired session of an id with ':' completely", async () => {
			const rs = instance();
			const { token } = await rs.create({ app, id: "tenant:43", ip: "127.0.0.1" });
			await raw.zAdd(`${ns}SESSIONS`, { score: 1, value: `${app}:${token}:tenant:43` });
			await internals(rs)._wipe();
			assert.equal(await raw.zCard(`${ns}SESSIONS`), 0);
			assert.equal(await raw.zCard(`${ns}${app}:_sessions`), 0);
			assert.equal(await raw.exists(`${ns}${app}:us:tenant:43`), 0);
			assert.equal(await raw.exists(`${ns}${app}:${token}`), 0);
		});
	});

	describe("H4: quit()", () => {
		it("closes the subscriber and clears the cache", async () => {
			const rs = instance({ cachetime: 10 });
			const { token } = await rs.create({ app, id: "quitter", ip: "127.0.0.1" });
			await rs.get({ app, token });
			assert.equal(internals(rs).cache?.size, 1);
			await rs.kill({ app, token });
			await rs.quit();
			assert.equal(internals(rs).redis.isOpen, false);
			assert.equal(internals(rs).redissub?.isOpen, false);
			assert.equal(internals(rs).cache?.size, 0);
		});
	});

	describe("M1: kill()", () => {
		it("sends only one MULTI (no stats update before the delete)", async () => {
			const rs = instance();
			const { token } = await rs.create({ app, id: "killme", ip: "127.0.0.1" });
			const client = internals(rs).redis;
			const original = client.multi;
			let count = 0;
			client.multi = (...args: unknown[]) => {
				count++;
				return original.apply(client, args);
			};
			const resp = await rs.kill({ app, token });
			client.multi = original;
			assert.equal(resp.kill, 1);
			assert.equal(count, 1);
		});
	});

	describe("M2 and M3: no_resave sessions", () => {
		it("set() returns the correct write counter", async () => {
			const rs = instance();
			const { token } = await rs.create({ app, id: "noresave1", ip: "127.0.0.1", ttl: 100, no_resave: true });
			const session = await rs.set({ app, token, d: { a: 1 } });
			assert.equal(session?.w, 2);
			assert.equal(await raw.hGet(`${ns}${app}:${token}`, "w"), "2");
		});
		it("get() keeps the expiry time (la + ttl) when the session is idle for 1 second", async () => {
			const rs = instance();
			const { token } = await rs.create({ app, id: "noresave2", ip: "127.0.0.1", ttl: 100, no_resave: true });
			const key = `${ns}${app}:${token}`;
			const now = Math.floor(Date.now() / 1000);
			await raw.hSet(key, { la: now - 1, ttl: 20 });
			await rs.get({ app, token });
			const [la, ttl] = await raw.hmGet(key, ["la", "ttl"]);
			assert.equal(Number(la) + Number(ttl), now - 1 + 20);
		});
	});

	describe("M4: client options", () => {
		it("uses options.socket.host and port when host and port are not given, and does not change the caller's object", async () => {
			const options = { socket: { host: "localhost", port: 6379 } };
			const rs = instance({ options });
			assert.equal(internals(rs).redis.options?.socket?.host, "localhost");
			assert.equal(await rs.ping(), "PONG");
			assert.deepEqual(options, { socket: { host: "localhost", port: 6379 } });
		});
		it("options.url wins over host and port (compatibility)", async () => {
			const rs = instance({ host: "10.255.255.1", port: 7000, options: { url: "redis://127.0.0.1:6379" } });
			assert.equal(await rs.ping(), "PONG");
		});
		it("host and port options still win over options.socket (compatibility)", () => {
			const rs = instance({ host: "127.0.0.1", port: 6379, options: { socket: { host: "localhost", port: 6390 } } });
			assert.equal(internals(rs).redis.options?.socket?.host, "127.0.0.1");
			assert.equal(internals(rs).redis.options?.socket?.port, 6379);
		});
	});

	describe("M5 and M6: cache", () => {
		it("a change of a returned session does not change the cache", async () => {
			const rs = instance({ cachetime: 10 });
			const { token } = await rs.create({ app, id: "cache1", ip: "127.0.0.1", d: { a: 1 } });
			const first = await rs.get({ app, token });
			assert.ok(first?.d);
			first.d.a = 999;
			const second = await rs.get({ app, token });
			assert.equal(second?.d?.a, 1);
		});
		it("keeps a cache entry for max. half of the session ttl", async () => {
			const rs = instance({ cachetime: 60 });
			const { token } = await rs.create({ app, id: "cache2", ip: "127.0.0.1", ttl: 10 });
			await rs.get({ app, token });
			const remaining = internals(rs).cache?.getRemainingTTL(`${app}:${token}`) ?? 0;
			assert.ok(remaining > 0 && remaining <= 5000, `remaining cache time ${remaining} ms`);
		});
	});

	describe("M7: wiper", () => {
		it("removes more expired sessions than one batch", async () => {
			const rs = instance();
			const tokens = await Promise.all(Array.from({ length: 150 }, (_, i) => rs.create({ app, id: `wipe_${i}`, ip: "127.0.0.1" })));
			await Promise.all(tokens.map(({ token }, i) => raw.zAdd(`${ns}SESSIONS`, { score: 1, value: `${app}:${token}:wipe_${i}` })));
			await Promise.all([internals(rs)._wipe(), internals(rs)._wipe()]);
			// Other tests of this file still have live sessions. Check only the sessions of this test.
			const left = (await raw.zRange(`${ns}SESSIONS`, 0, -1)).filter((member) => member.includes(":wipe_"));
			assert.deepEqual(left, []);
			const leftInApp = (await raw.zRange(`${ns}${app}:_sessions`, 0, -1)).filter((member) => member.includes(":wipe_"));
			assert.deepEqual(leftInApp, []);
			assert.equal(await raw.exists(`${ns}${app}:${tokens[0]?.token}`), 0);
		});
	});

	describe("M8: killsoid() with cache", () => {
		it("counts only the deleted sessions", async () => {
			const rs = instance({ cachetime: 10 });
			const created = [];
			for (let i = 0; i < 3; i++) {
				created.push(await rs.create({ app, id: "multi", ip: "127.0.0.1" }));
			}
			// One session hash is already gone
			await raw.del(`${ns}${app}:${created[0]?.token}`);
			const resp = await rs.killsoid({ app, id: "multi" });
			assert.equal(resp.kill, 2);
		});
	});

	describe("M10: module format", () => {
		it("require() gives the class, .default too", () => {
			const loaded = require("../src/index") as { default: unknown };
			assert.equal(typeof loaded, "function");
			assert.equal(loaded.default, loaded);
			assert.equal(loaded, RedisSessions);
		});
	});

	describe("L2: token length after 2059", () => {
		it("still makes 64-char tokens that pass the validation when the time part has 9 chars", async () => {
			const rs = instance();
			const realNow = Date.now;
			Date.now = () => 36 ** 8 + 1000;
			let token: string;
			try {
				token = createToken();
			} finally {
				Date.now = realNow;
			}
			assert.match(token, /^[A-Ya-z\d]{54}Z[\da-z]{9}$/);
			// Valid format: no error, the session does not exist
			assert.equal(await rs.get({ app, token }), null);
		});
	});

	describe("L5: error class", () => {
		it("throws a RedisSessionsError with the same name, message and stack header as 4.0.0", async () => {
			const rs = instance();
			// @ts-expect-error testing purposes
			const err = await rs.get({ app }).catch((e: unknown) => e);
			assert.ok(err instanceof RedisSessionsError);
			assert.ok(err instanceof Error);
			assert.equal(err.name, "missingParameter");
			assert.equal(err.code, "missingParameter");
			assert.equal(err.message, "No token supplied");
			// 4.0.0 gave the same header (V8 formats the stack when it is first read)
			assert.match(err.stack ?? "", /^missingParameter: No token supplied\n/);
		});
		it("is a named export for require() and import", async () => {
			const loaded = require("../src/index") as { RedisSessionsError: unknown };
			assert.equal(loaded.RedisSessionsError, RedisSessionsError);
		});
	});

	describe("L6: wiper timer", () => {
		it("does not keep the process alive by itself", () => {
			const rs = instance({ wipe: 600 });
			assert.equal(internals(rs).wiperInterval?.hasRef(), false);
		});
	});

	describe("L7: cache race", () => {
		it("does not cache data when an invalidation comes during the Redis read", async () => {
			const rs = instance({ cachetime: 10 });
			const { token } = await rs.create({ app, id: "race", ip: "127.0.0.1" });
			// Wait until the subscriber listens
			await rs.set({ app, token, d: { a: 1 } });
			const client = internals(rs).redis as unknown as { hmGet: (...args: unknown[]) => Promise<unknown> };
			const original = client.hmGet;
			client.hmGet = async (...args: unknown[]) => {
				const result = await original.apply(client, args);
				// Another instance changes the session after this read
				await raw.publish(`${ns}cache`, `${app}:${token}`);
				await setTimeout(50);
				return result;
			};
			try {
				await rs.get({ app, token });
			} finally {
				client.hmGet = original;
			}
			assert.equal(internals(rs).cache?.has(`${app}:${token}`), false);
			// Without a race, the next read is cached as before
			await rs.get({ app, token });
			assert.equal(internals(rs).cache?.has(`${app}:${token}`), true);
		});
	});

	describe("M11: create()", () => {
		it("does not change the options object of the caller", async () => {
			const rs = instance();
			const options = { app, id: "nochange", ip: "127.0.0.1" };
			await rs.create(options);
			assert.deepEqual(options, { app, id: "nochange", ip: "127.0.0.1" });
		});
	});
});
