---
summary: In-depth code review of redis-sessions 4.0.0 (commit 60b94a0). Lists defects by severity with evidence, plus tooling, test, documentation and dependency findings.
status: active
owner: Patrick Liess
updated: 2026-12-02
---

# Code review: redis-sessions 4.0.0

## 1. Scope and method

| Item | Value |
|---|---|
| Version | `4.0.0` (published to npm on 2024-01-22) |
| Commit | `60b94a0` (`develop` = `master`) |
| Files | `index.ts` (894 lines), `test/test.ts` (971 lines), `package.json`, `tsconfig.json`, `.eslintrc.js`, `.npmignore`, `README.md`, `_docs/*` |
| Runtime for checks | Node 24.18.0, Redis 8.8.1 (local), dependencies from `package-lock.json` |

Method:

1. Read all source, test, configuration and documentation files.
2. Ran the test suite as baseline. Result: all tests pass.
3. Ran check scripts against a local Redis in a separate namespace (`rsreview`). Each "Evidence" line below is a measured result, not an assumption.

All line numbers refer to `index.ts` at commit `60b94a0`, unless the text names a different file.

Severity levels:

- **Critical**: can crash the host application or break session security.
- **High**: data corruption, denial of service or a broken release process.
- **Medium**: wrong results or wrong behavior in specific conditions.
- **Low**: edge cases, small inconsistencies.
- **Nit**: style and maintenance.

## 2. Summary

Status on 2026-12-02 (working tree, not committed). Section 11 gives the details of each fix.

| ID | Severity | Finding | Status |
|---|---|---|---|
| C1 | Critical | No `error` listener on the Redis clients. A Redis connection error crashes the host process. | ✅ Fixed |
| C2 | Critical | Session tokens come from `Math.random()`. This is not a secure random source. | ✅ Fixed |
| H1 | High | The `id` regex has exponential run time (ReDoS). One request can block the event loop. | ✅ Fixed |
| H2 | High | `lodash` 4.17.21 has a prototype pollution advisory in `_.omit`. The module calls `_.omit` with keys from user data. | ✅ Fixed |
| H3 | High | An `id` that contains `:` corrupts the indexes. The wiper retries these entries forever. | ✅ Fixed |
| H4 | High | `quit()` does not close the subscriber client. The process does not stop when the cache is on. | ✅ Fixed |
| H5 | High | The publish process does not build or test. The lint step checks no files. | ✅ Fixed |
| M1 | Medium | Typo `_nouupdate` in `kill()`. Each kill does a full read with stats update before the delete. | ✅ Fixed |
| M2 | Medium | `set()` returns `w: 0` for `no_resave` sessions. | ✅ Fixed |
| M3 | Medium | `no_resave` sessions lose 1 second on each access with `idle == 1`. | ✅ Fixed |
| M4 | Medium | `options.socket.host` and `options.socket.port` are ignored. The caller's options object is changed. | ✅ Fixed |
| M5 | Medium | The cache returns a shared object. A change by one caller changes the cache for all callers. | ✅ Fixed |
| M6 | Medium | A cache hit does not refresh the session in Redis. With `cachetime >= ttl`, active sessions expire. | ✅ Fixed |
| M7 | Medium | Session cleanup depends only on the wiper. There is no Redis `EXPIRE`. Wiper errors are not caught. | 🟡 Partly fixed |
| M8 | Medium | `killsoid()` counts results with fixed index steps. The steps are wrong when the cache is on. | ✅ Fixed |
| M9 | Medium | Public types leak node-redis internals and internal flags. | 🟡 Partly fixed |
| M10 | Medium | CommonJS users must use `require("redis-sessions").default`. No `exports` field. | ✅ Fixed |
| M11 | Medium | `create()` changes the caller's options object. | ✅ Fixed |
| L1–L8 | Low | See section 5. | L2, L5, L6, L7 fixed. L1, L3, L4, L8 not changed (they would change behavior). |
| N1–N7 | Nit | See section 6. | ✅ All fixed (N3: one error message stays for compatibility) |

## 3. Critical findings

### C1 – No `error` listener: a Redis error crashes the host process

- **Location:** lines 106–110, 127–129 (client creation), 115 and 658–661 (`connect()`), 133 and 787–798 (`subscribe()`).
- **Problem:** node-redis emits an `error` event on every socket error. If no listener exists, Node throws the error and the process stops. The module creates two clients (`redis`, `redissub`) and never adds a listener. The clients are private, so the user cannot add a listener. In addition, the constructor starts `this.connect()` without a `catch`. A rejected connect is an unhandled rejection.
- **Evidence:** `new RedisSessions({ port: 6399 })` (no Redis on that port). The process stopped after a few milliseconds with exit code 1: `Error: connect ECONNREFUSED 127.0.0.1:6399 ... Emitted 'error' event on Commander instance`.
- **Effect:** a Redis restart, failover or network problem stops every application that uses this module.
- **Proposal:**
  1. Add an `error` listener to both clients.
  2. Make `RedisSessions` an `EventEmitter` and forward the errors, or accept an `onError` callback option.
  3. Add a `catch` to the connect and subscribe promises. Give the stored error to the next method call.
- **Status: ✅ Fixed.** Both clients have an `error` listener. `RedisSessions` extends `EventEmitter` and gives the errors to its `error` listeners. Without a listener, the errors are ignored and node-redis connects again by itself. The connect and subscribe promises have a `catch`. Wiper errors are caught. `quit()` does not wait for a connection when Redis cannot be reached. Tests: `test/fixes.ts`, "C1".

### C2 – Session tokens are not cryptographically random

- **Location:** lines 675–685 (`_createToken`).
- **Problem:** the token is 55 characters from `Math.random()` plus `Z` plus `Date.now().toString(36)`. `Math.random()` in V8 is xorshift128+. An attacker who sees some outputs can calculate the internal state and predict the next tokens. A session token is a credential, so this is session hijacking risk. The time suffix also shows when the session was created.
- **Proposal:** use `crypto.randomBytes()` or `crypto.randomInt()` from `node:crypto`. Keep the format: 64 characters from `[A-Za-z0-9]`. Existing tokens stay valid, because the validation regex does not change. This also fixes L2.
- **Status: ✅ Fixed.** Each random character comes from `crypto.randomInt()` (secure, no modulo bias). The token format does not change (55 characters, `Z`, time in base 36). L2 is fixed separately. Test: `test/fixes.ts`, "C2".

## 4. High and medium findings

### H1 – ReDoS in the `id` regex

- **Location:** line 803: `id: /^(.*?){1,128}$/`.
- **Problem:** the group `(.*?)` can match any length, and the quantifier repeats it up to 128 times. When the match fails (for example, the `id` contains a line break), the engine tries all splits of the string. The run time doubles with each extra character. The regex also does not limit the length: each repetition can match many characters.
- **Evidence:**

  | `id` | Time for `create()` |
  |---|---|
  | 22 × `a` + `\n` | 46 ms |
  | 24 × `a` + `\n` | 186 ms |
  | 30 characters (calculated) | approx. 12 s |
  | 40 characters (calculated) | approx. 3 h |

  An `id` with 5000 characters was accepted. The documentation says 1–128 characters.
- **Effect:** the `id` often comes from user input (for example an email address at login). One request blocks the Node event loop and stops the full process.
- **Proposal:** use `/^.{1,128}$/` (same meaning, linear run time) or a length check. Decide if line breaks are allowed.
- **Status: ✅ Fixed.** The new regex is `/^.+$/`. It accepts exactly the same values as the old regex: 1 or more characters, no line breaks, no length limit. The run time is linear. A 128-character limit is not added, because existing users can have longer ids. Tests: `test/fixes.ts`, "H1".

### H2 – Vulnerable `lodash` used on user data

- **Location:** lines 226, 567, 569, 584 (`_.omit`), 109 and 128 (`_.merge`).
- **Problem:** `npm audit --omit=dev` reports one high advisory for the runtime dependencies: lodash 4.0.0–4.17.23, `GHSA-xxjr-mmjv-4gpg` (prototype pollution in `_.unset`, `_.omit`, `_.pullAt`). `_.omit` accepts paths. `create()` and `set()` call `_.omit(d, nullkeys)`, and `nullkeys` are the keys of `d` that the caller sends with a `null` value. A key such as `"constructor.prototype.toString"` becomes a path into `Object.prototype`.
- **Proposal:** remove `lodash`. All calls have a short native replacement (`Object.keys`, object spread, `Set`, `typeof`). This also removes one runtime dependency.
- **Status: ✅ Fixed** (refresh). `lodash` is removed. The native helpers give the same results, and keys are always literal keys, never paths.

### H3 – An `id` with `:` corrupts the indexes

- **Location:** lines 392–398 (`killall`), 878–885 (`_wipe`).
- **Problem:** members are stored as `{token}:{id}` and `{app}:{token}:{id}`. Since version 1.3.0, an `id` can contain any UTF-8 character, also `:`. `killall` and `_wipe` use `split(":")` and read only one part as `id`. For `id = "tenant:42"` they use `tenant`.
- **Evidence:**
  - After `killall`, the set `us:tenant:42` and the `_users` member `tenant:42` still exist.
  - After `_wipe`, the hash is deleted, but the `SESSIONS` entry and the `_sessions` entry still exist. The next wipe finds the same `SESSIONS` entry again. The wiper retries it on every run, forever.
- **Effect:** `soid`, `soapp`, `activity` and `killsoid` give wrong results. The `SESSIONS` set grows.
- **Proposal:** split at the first `:` only. `app` and `token` never contain `:`, so the remainder is the `id`.
- **Status: ✅ Fixed.** `killall`, `_wipe` and `soapp` split at the first `:` only. Entries that an older version left in `SESSIONS` are removed completely by the next wiper run. Tests: `test/fixes.ts`, "H3".

### H4 – `quit()` does not close the subscriber

- **Location:** lines 495–503.
- **Problem:** `quit()` closes `redis` and stops the wiper, but does not close `redissub`. The open connection keeps the Node process alive.
- **Evidence:** with `cachetime: 10`, the process was still alive 6 s after `quit()`. The test suite hides this with `process.exit(0)` in the `after` hook (`test/test.ts:37–41`).
- **Effect:** the README names AWS Lambda as the reason for `quit()`. There, the function can run until its timeout.
- **Proposal:** close `redissub` in `quit()`, and clear the LRU cache.
- **Status: ✅ Fixed.** `quit()` closes both clients and clears the cache. `npm test` now runs without `--test-force-exit`, and the test process stops by itself. Test: `test/fixes.ts`, "H4".

### H5 – Release process does not build or test

- **Location:** `package.json` scripts, `.npmignore`.
- **Problems:**
  1. `prepublishOnly` runs only `npm run lint`. It does not build and does not test. `dist/` is in `.gitignore`. `npm publish` sends the local `dist/` folder, also when it is old.
  2. `npm run lint` runs `eslint` with no file arguments. ESLint 8 then checks no files and returns exit code 0. The lint gate does nothing. A direct run on `index.ts` shows 2 warnings.
  3. `.npmignore` is a block list. Each new file in the repository goes into the package. A dry run (`npm pack --dry-run`) included the temporary check scripts of this review and `.nvmrc`.
- **Proposal:** add a `files` allow list (`dist`, `README.md`, `CHANGELOG.md`, `LICENSE.md`). Set `prepublishOnly` to build and test. Make the lint command name its files.
- **Status: ✅ Fixed** (refresh). `files` allow list, `prepublishOnly` = lint + build + test, lint = `biome check .`, `.npmignore` removed.

### M1 – Typo `_nouupdate` in `kill()`

- **Location:** line 329.
- **Problem:** `kill()` gives `_nouupdate: true` to `get()`, but `get()` reads `_noupdate`. TypeScript does not report the typo, because the object is first assigned to a variable (no excess property check).
- **Evidence:** `kill()` sends two `MULTI` blocks. Expected: one.
- **Effect:** before the delete, each kill increments `r`, writes `la`, writes three `ZADD` commands and writes the session to the local cache. With the cache on, `kill()` can also act on a stale cache entry.
- **Proposal:** fix the name. Better: move the internal flags out of the public `get()` signature (see M9).
- **Status: ✅ Fixed.** `kill()` calls the private `_get()` with `_noupdate: true`. Test: `test/fixes.ts`, "M1".

### M2 – `set()` returns `w: 0` for `no_resave` sessions

- **Location:** lines 574–597, 669–671.
- **Problem:** `set()` reads the new write counter from `reply[3]`. For `no_resave` sessions, `_createMultiStatement` adds an `HSET ttl` command, so `reply[3]` is the `HSET` result (0) and not the `HINCRBY` result.
- **Evidence:** `set()` returned `w = 0`. The stored value was `w = 2`.
- **Proposal:** keep the index of the `HINCRBY` command, or read the reply by a known position from the end.
- **Status: ✅ Fixed.** `set()` calculates the index of the `HINCRBY` reply from the number of commands of `_createMultiStatement`. Test: `test/fixes.ts`, "M2".

### M3 – `no_resave` sessions lose time

- **Location:** lines 300–304, 574–579, 669–671, 732–736.
- **Problem:** for `no_resave` sessions, `_prepareSession` returns the remaining time (`ttl - idle`). `get()` and `set()` write this value back as `ttl`, but they write `la` only when `idle > 1`. When `idle == 1`, the stored `ttl` goes down by 1 and `la` stays the same. The session then expires 1 second earlier. This repeats on each access in the same second.
- **Proposal:** store an absolute expiry time for `no_resave` sessions (for example a field `exp`). Then no recalculation is necessary.
- **Status: ✅ Fixed.** A new field would change the data format for other clients. So for `no_resave` sessions, the code writes the remaining `ttl` and `la` together, with the same time value that it used to calculate `idle`. `la + ttl` (the expiry time) then stays the same. The data format does not change. Test: `test/fixes.ts`, "M3".

### M4 – Socket options are ignored and the caller's object changes

- **Location:** lines 109, 128.
- **Problem:** `_.merge(options, { socket: { port, host } })` writes the default host and port over the values in `options.socket`. `_.merge` also changes its first argument, which is the caller's object.
- **Evidence:** `options: { socket: { host: "10.1.2.3", port: 7000 } }` gave a client for `127.0.0.1:6379`. After the call, the caller's object contained `host: "127.0.0.1"`, `port: 6379` and other defaults from node-redis.
- **Effect:** only `options.url` works. A user who sets `socket.host` (for example with TLS) connects to the wrong server.
- **Proposal:** use the values in this order: `options.socket.*`, then `host`/`port`, then the defaults. Make a copy and do not change the input.
- **Status: ✅ Fixed.** The order is: `host`/`port` option, then `options.socket.host`/`port`, then the defaults. The `host`/`port` options stay first, so that existing configurations connect to the same server as before. The caller's object does not change. Tests: `test/fixes.ts`, "M4".

### M5 – The cache returns a shared object

- **Location:** lines 270–274, 296–298.
- **Problem:** `get()` returns the object that is stored in the LRU cache. If the caller changes the object, the next cache hit returns the changed object.
- **Evidence:** `g1.d.a = 999` on a returned session. The next `get()` returned `d.a = 999`.
- **Proposal:** return a copy (`structuredClone`), or freeze the stored object and document it.
- **Status: ✅ Fixed.** The cache stores a copy, and each cache hit returns a new copy. Test: `test/fixes.ts`, "M5".

### M6 – Cache hits do not refresh the session in Redis

- **Location:** lines 269–275.
- **Problem:** a cache hit returns at once. It does not update `la`, `r` or the `SESSIONS` score. If `cachetime` is equal to or longer than the session `ttl`, a session that the user uses all the time can expire in Redis. The module does not check the relation between `cachetime` and `ttl`.
- **Proposal:** document the rule `cachetime < ttl`, or refresh in the background on a cache hit when the stored data is older than a limit.
- **Status: ✅ Fixed.** A cache entry is kept for `min(cachetime, ttl / 2)`, where `ttl` is the remaining session time. A session that is used at least every `ttl / 2` seconds is then extended in Redis before it expires. A `no_resave` session is never returned from the cache after its expiry. Configurations with `cachetime <= ttl / 2` (the documented use) do not change. Cache hits still do not change `r` and `idle`, as documented. Test: `test/fixes.ts`, "M6".

### M7 – Cleanup depends on the wiper only

- **Location:** lines 138–144, 871–889.
- **Problems:**
  1. Session keys have no Redis `EXPIRE`. If no process runs the wiper (`wipe: 0` everywhere, or short Lambda runs that stop before the first interval), the keys stay in Redis forever.
  2. Each instance runs its own wiper. With N processes, Redis does the same work N times.
  3. `_wipe` reads all expired entries without `LIMIT` and kills them one at a time (one round trip each).
  4. `setInterval` calls an `async` function. A rejected promise is not caught (see C1).
- **Proposal:** set `EXPIRE` on the session hash as a safety net. Use `LIMIT` and send kills in batches. Catch and forward errors.
- **Status: 🟡 Partly fixed.**
  - Fixed: wiper errors are caught and go to the `error` listeners (item 4). Two wipes never run at the same time. The wiper deletes sessions in parallel batches of 100 (item 3).
  - Not changed: no Redis `EXPIRE` (item 1). Other clients (rest-sessions, other platforms) read and extend the same sessions through the documented data model, but they do not know about an `EXPIRE`. Active sessions could then disappear. An `EXPIRE` would also change the `killsoid` count for expired sessions. Each instance still runs its own wiper (item 2). Use `wipe: 0` on all processes but one, if necessary.
  - Test: `test/fixes.ts`, "M7".

### M8 – `killsoid()` counts with fixed index steps

- **Location:** lines 444–470.
- **Problem:** the code reads every fourth reply, from index 3. Without cache, each token adds 4 commands. With cache, each token adds 5 commands (`PUBLISH`). The step is then wrong, and the code adds other replies.
- **Evidence:** with cache and 3 sessions, the result was `{ kill: 3 }`. This is correct only by chance, because the other replies are also `1`.
- **Proposal:** store the index of each `DEL` command when the command is added.
- **Status: ✅ Fixed.** `killsoid()` stores the index of each `DEL` command. Test: `test/fixes.ts`, "M8" (3 sessions, 1 hash already deleted: result 2; before the fix: 3).

### M9 – Public types leak internals

- **Location:** `dist/index.d.ts:91` and `:97`, lines 12, 263.
- **Problems:**
  1. `kill()` and `killall()` return `{ kill: RedisCommandRawReply }`. This is a node-redis internal type, not `number`.
  2. `RedisSessionsOptions.options` is `RedisClientOptions`. Each node-redis major version changes the public type of this module.
  3. `_noupdate` and `_nocache` are part of the public `get()` signature. A caller can skip the stats update.
- **Proposal:** declare explicit return types for all public methods. Move the flags to a private method.
- **Status: 🟡 Partly fixed.**
  - Fixed: all public methods have explicit return types. `kill()` and `killall()` return `{ kill: number }`. The module uses the private method `_get()` for the internal flags.
  - Not changed, for compatibility: the public `get()` still accepts `_noupdate` and `_nocache`, and they still work. They are marked `@deprecated`. `RedisSessionsOptions.options` stays `RedisClientOptions` of node-redis, because it is the documented way to give client options.

### M10 – CommonJS default export

- **Location:** line 893, `package.json`.
- **Problem:** TypeScript compiles `export default` to `exports.default`. `const RedisSessions = require("redis-sessions")` gives an object, and `new RedisSessions()` fails with "not a constructor". The same is true for a plain Node.js ES module: `import RS from "redis-sessions"` gives the `module.exports` object, not the class. Only TypeScript and bundlers (which read `__esModule`) get the class. The README and the migration guide do not tell this. `package.json` has no `exports` field.
- **Evidence:** `node --input-type=module -e 'import RS from "redis-sessions"; console.log(typeof RS)'` prints `object`.
- **Proposal:** add a named export (`export { RedisSessions }`), add an `exports` field and show the CommonJS form in the README. For the next major version, think about `module.exports = RedisSessions` with a `default` property, or an ESM build.
- **Status: ✅ Fixed.** `module.exports` is the class. The class has the properties `default` (the class) and `__esModule`. These forms all give the class: `require("redis-sessions")`, `require("redis-sessions").default`, `import RS from "redis-sessions"` (TypeScript, bundlers and plain Node.js ESM), and `.default` of the ESM import. The type declarations do not change. `package.json` has an `exports` field (refresh). Test: `test/fixes.ts`, "M10".

### M11 – `create()` changes the caller's options object

- **Location:** lines 196, 226.
- **Problem:** `create()` writes `options.d`.
- **Evidence:** after `create({ app, id, ip })`, the caller's object had `d: {}`.
- **Proposal:** use a local variable.
- **Status: ✅ Fixed.** `create()` uses a local variable. The dummy key `___duMmYkEy` is removed (N4): `d` is validated only when it is given, which has the same result. Test: `test/fixes.ts`, "M11".

## 5. Low findings

| ID | Location | Finding | Proposal | Status |
|---|---|---|---|---|
| L1 | 207, 216, 826 | `ttl: 0` passes the validation (it is falsy, so the default is checked) and is stored as `0`. The session expires at once. There is no maximum `ttl`. The old doc comment says 1–2592000, the code says ≥ 10. | Validate the real value. Define one range and use it in code and docs. | ⏸ **Not changed.** A rejected `ttl: 0` or a maximum would turn calls that work today into errors. The doc comment now says "≥ 10". |
| L2 | 684, 805 | Token = 55 + 1 + `Date.now().toString(36)`. From 2059-05-25 the time part has 9 characters, the token has 65 characters, and the validation rejects all new tokens. | Fixed with C2. | ✅ **Fixed.** The random part is `63 - length of time part` characters. Until 2059 this is 55, as before. From 2059 it is 54, and the token keeps 64 characters. Test: "L2". |
| L3 | 804 | `ip` is checked for length 1–39 only. An IPv6 address with an embedded IPv4 part has up to 45 characters and is rejected. The docs say "valid IP4". | Use length 1–45 or `net.isIP()`. Update the docs. | ⏸ **Not changed.** A longer limit or `net.isIP()` would accept or reject other values than today. The doc comment now says "1–39 chars". |
| L4 | 377–420 | `killall` reads all sessions with one `ZRANGE` and deletes them in one `MULTI`. For large apps this blocks Redis. `DEL` on the `us:` sets also removes tokens of sessions that were created after the `ZRANGE`. | Work in batches with `ZSCAN` or `ZRANGE ... LIMIT`. | ⏸ **Not changed.** Batches would remove the atomic `MULTI`. `SREM` instead of `DEL` would leave stale tokens (from older bugs) in the `us:` sets, which 4.0.0 removes. |
| L5 | 688–705 | Errors are plain `Error` objects with a changed `name`. There is no exported error class. The `_.isString(err)` branch is always true. | Export a `RedisSessionsError` class with a `code`. | ✅ **Fixed.** Validation errors are `RedisSessionsError` (extends `Error`) with the same `name`, `message` and stack header as before, plus `code`. Named export for `import` and `require()`. The dead branch is removed. Test: "L5". |
| L6 | 143 | The wiper interval starts before the connection exists, and it is not `unref()`-ed. | Start after connect. Call `unref()`. | ✅ **Fixed** (`unref()`). The Redis connection keeps the process alive while it is open, so nothing changes for a running app. The start time stays: `_wipe` waits for the connection. Test: "L6". |
| L7 | 553–593 | Race: a `get()` between the read and the `EXEC` of `set()` can put old data into the cache after the invalidation message. The old data then stays for `cachetime`. | Document it, or use a version counter. | ✅ **Fixed.** Each Redis read that can write to the cache is registered per key. An invalidation message during the read marks it as stale, and the result is then not cached. The returned value does not change. Test: "L7". |
| L8 | 613–653 | `soid()` and `soapp()` do not return the token. A caller cannot kill one listed session. | Add `token` to the returned objects. | ⏸ **Not changed.** Apps that send this output to the browser (for example a list of active devices) would then show the session tokens of other sessions. That is a security risk. |

## 6. Nits

| ID | Finding | Status |
|---|---|---|
| N1 | The connect check (`if (!this.connected) ...`) is repeated in each public method. Use one private `ready()` helper. | ✅ Fixed (`ready()`, `subscriberReady()`) |
| N2 | `_now()` uses `Number.parseInt("" + Date.now() / 1000)`. Use `Math.floor(Date.now() / 1000)`. | ✅ Fixed (same result) |
| N3 | Typos: `nochache` (line 29), `containt` (851, also in a test), `trows` (808), ``Don`t`` (467), `insertet` (238). The message `d must containt at least one key.` is part of the observable behavior. | ✅ Fixed in all comments. The error message `d must containt at least one key.` stays, because callers can compare it. |
| N4 | The dummy key `___duMmYkEy` in `create()` is a work-around for the `d` validation. A direct `if (options.d)` is clearer. | ✅ Fixed (with M11) |
| N5 | `tsconfig.json` includes `wcb/index.ts` and `wcb/test.ts`, which do not exist, and excludes `/res/*.json`, which does not exist. | ✅ Fixed (refresh) |
| N6 | The dev dependency `typescript-eslint@^0.0.1-alpha.0` is an empty placeholder package. `@typescript-eslint/parser` is used in `.eslintrc.js` but is not a direct dependency. | ✅ Fixed (refresh) |
| N7 | The class doc comment shows `require("redis-sessions")` and a link to the old `mranney/node_redis` repository. | ✅ Fixed |

## 7. Test findings

| ID | Finding |
|---|---|
| T1 | (Fixed in 5.1: independent tests in `test/api.test.ts`, test clock instead of real waits, about 1.5 s.) One file with shared state. The tests depend on their order. Real waits (`setTimeout`) make the suite take approx. 20 s. `process.exit(0)` in `after` hides open handles (see H4). |
| T2 | (Fixed: namespace `rstest`.) The tests use the default Redis database and the default namespace `rs`, and run `killall` on the apps `test` and `TEST`. On a developer machine this can delete real data. |
| T3 | (Fixed: `assert.rejects`.) Two negative tests (`test/test.ts:220–238`) do not have `throw new Error("Test Failed")` in the `try` block. They pass also when `create()` does not throw. |
| T4 | (Fixed except `ttl: 0`: see `test/fixes.ts`.) No tests for: `_wipe`, `killsoid` with cache, `set` on `no_resave` sessions, `id` with `:`, `quit()` with cache, `options.socket`, connection errors, `ttl: 0`. Each confirmed defect in this review has no test. |
| T5 | (Fixed: `node:assert`.) `should` had its last release in 2017. `node:assert/strict` is built in. |
| T6 | (Fixed: `npm test` builds first.) The tests run against the compiled `dist/` folder. A test run needs a build first. |

## 8. Documentation findings

| File | Finding | Status |
|---|---|---|
| `README.md` | The list of constructor options does not include `cachetime`. | ✅ Fixed |
| `README.md` | The `killsoid` example has no `await`. | ✅ Fixed |
| `README.md` | "Every `set()` or `kill*` method will flush the cache." Correct: only the entry of the changed session is removed. | ✅ Fixed |
| `README.md` | Performance numbers are from a 2018 MacBook Pro. A comment in the tests names Travis, which the repository does not use anymore. | ✅ Fixed. New numbers measured on 2026-12-02 (Apple M5 Max, Node 24, Redis 8.8). The Travis comment is gone. |
| `README.md` | Links to `rest-sessions` and `connect-redis-sessions`, which do not work with 4.x. | ✅ Fixed. One clear note: both are built on 3.x and do not work with 4 or later as a dependency. |
| `_docs/redis_data_structure.md` | Does not show the `no_resave` field, the pub/sub channel `{ns}cache`, or that the prefix `rs:` is the configurable namespace. | ✅ Fixed. Also shows the `:` rule for ids and that there is no `EXPIRE`. |
| `index.ts` doc comments | `ip` "must be a valid IP4 address"; `ttl` "between 1 and 2592000". Both do not agree with the code. | ✅ Fixed |

More documentation fixes that the review did not list:

- `README.md`: the `set` example had a syntax error (missing comma). The example type used `unread_msg`, but the examples used `unread_msgs`. "activity" was described as sessions, but it counts unique users. The `wipe` description said "greater than 10", but values below 10 are set to 10. Typos in "TypeScript pitfalls".
- `_docs/migration_v3_to_v4.md`: the async example was never called (`})` instead of `})()`), and the same type error as in the README.
- New: `_docs/migration_v4_to_v5.md` (requirements, checklist, rolling update). The README has a new "Upgrade notes" section.

## 9. Dependency status (2026-12-02)

| Package | Used | Latest | Note |
|---|---|---|---|
| Node.js (`engines`) | `>=16.0.0` | 26.14 (Active LTS) | Node 16, 18 and 20 are end of life. Node 22 is maintenance LTS until 2027-04. |
| `.nvmrc` | `20.11.0` | — | — |
| `redis` | `^4.6.11` | `6.4.0` | Two major versions. `quit()` is replaced by `close()`. Requires Node ≥ 20. |
| `lru-cache` | `^10.1.0` | `11.5.4` | Requires Node 20 or ≥ 22. |
| `lodash` | `^4.17.21` | `4.18.1` | High advisory in the installed version (H2). Can be removed. |
| `typescript` | `^5.2.2` | `7.0.2` | TypeScript 7 is the native (Go) compiler. |
| `@types/node` | `^20.11.5` | `26.x` | Match it to the lowest supported Node version. |
| `eslint` | `8.52.0` | `10.x` | ESLint 8 is end of life. `.eslintrc.js` is not supported in ESLint 10. |
| `mocha` | `^10.2.0` | `12.0.3` | — |
| `should` | `13.2.3` | `13.2.3` | Not maintained (T5). |

`npm audit` reports 14 advisories (1 critical, 10 high). 13 are in dev dependencies, 1 is `lodash` (runtime).

## 10. Recommended order

1. **Refresh (no behavior change):** update Node, TypeScript, node-redis, lru-cache and the tooling. Remove `lodash`. Fix the release process (H5) and the test isolation (T2).
2. **Security and stability fixes:** C1, C2, H1, H3, H4. Each with a test that fails before the fix.
3. **Correctness fixes:** M1, M2, M3, M4, M5, M8, M11, L1.
4. **API cleanup for the next major version:** M9, M10, L5, L8, cache rules (M6), `EXPIRE` safety net (M7).

## 11. Status (2026-12-02)

The work is in the working tree (not committed). It has three steps:

1. **Refresh:** dependencies, TypeScript, tooling, release process. Fixed H2, H5, N5, N6, T2, T3, T5.
2. **Fixes:** all C, H and M findings that were still open (C1, C2, H1, H3, H4, M1–M8, M10, M11), plus N1, N4, N7. M7 and M9 are partly fixed. The section of each finding tells what changed.
3. **Low findings and nits:** L2, L5, L6, L7, N2, N3. L1, L3, L4 and L8 are not changed, because each fix would change behavior (section 5 gives the reason for each).

### 11.1 Compatibility rule for the fixes

An existing user must be able to update without code changes. So the fixes follow these rules:

- The public API (methods, parameters, return values, error messages) does not change.
- The Redis data format does not change. Other clients (rest-sessions, other platforms) and older versions of this module can use the same Redis at the same time, for example during a rolling deployment.
- When a fix and full compatibility conflict, compatibility wins. Examples: the `id` length is not limited (H1), the `host`/`port` options still win over `options.socket` (M4), no Redis `EXPIRE` (M7), `get()` still accepts the internal flags (M9).
- The 87 tests from 4.0.0 pass without changes to their expected values.

### 11.2 Changes that a user can see

| Change | Before | After |
|---|---|---|
| Redis connection error | The process stops (exit code 1). | No crash. node-redis connects again. Errors go to `rs.on("error", ...)` if a listener exists. |
| Calls while Redis is not reachable at start | (Process stopped before.) | The calls wait until Redis is reachable. After `quit()`, they are rejected with `The client is closed`. |
| `quit()` with cache | The process does not stop. | Both connections close. The process can stop. |
| `require("redis-sessions")` | Gives `{ default: RedisSessions }`. | Gives the class. `.default` still works. |
| `get()` from the cache | Returns the cached object. | Returns a copy. |
| Cache time of an entry | `cachetime` | `min(cachetime, remaining ttl / 2)` |
| `set()` on a `no_resave` session | `w: 0` | The real write counter |
| `no_resave` session with access in the same second | Expires up to 1 s earlier per access. | Expires at `create time + ttl`. |
| `options.socket.host`/`port` without `host`/`port` option | Ignored (`127.0.0.1:6379`). | Used. |
| An `id` with `:` | `killall` and the wiper leave entries in Redis. | All entries are removed. |
| An `id` with a line break | Rejected after a long time (exponential). | Rejected at once. Same error message. |
| Validation errors | Plain `Error` with `name` = code | `RedisSessionsError` (extends `Error`), same `name` and `message`, new `code` field and named export |
| Tokens from 2059-05-25 | 65 chars, rejected by the validation | 64 chars (54 random chars) |

### 11.3 Tests

- Manual check (not in CI, because it starts its own `redis-server`): a Redis outage while the app runs. Result: the process survives, a call made during the outage waits and resolves when Redis is back, and the cache subscriber listens again (invalidation between two instances works).
- Manual check: v4.0.0 (from npm) and v5 share sessions in one Redis in both directions (create, get, set, soapp, activity, kill).
- `test/test.ts`: the 87 tests from 4.0.0 (ported to `node:test`).
- `test/fixes.ts`: 25 regression tests, one or more for each fixed finding. Tests named "compatibility" check that 4.0.0 behavior stays the same.
- `npm test` runs without `--test-force-exit`. The process stops by itself (H4).

### 11.4 Still open

| Finding | Note |
|---|---|
| M7 (part) | No `EXPIRE`, one wiper per instance. See M7. |
| M9 (part) | Internal flags in `get()` for compatibility. See M9. |
| L1, L3, L4, L8 | Not changed, because each fix would change behavior. Candidates for a later major version. |
| T1 | The tests in `test/test.ts` still depend on their order. |
| Documentation findings (section 8) | ✅ All fixed. |

### 11.5 Versions after the refresh

| Package | Before | After |
|---|---|---|
| Node.js (`engines`) | `>=16.0.0` | `>=22` |
| `.nvmrc` | `20.11.0` | `24` |
| `redis` | `^4.6.11` | `^6.4.0` |
| `lru-cache` | `^10.1.0` | `^11.5.4` |
| `lodash` | `^4.17.21` | removed |
| `typescript` | `^5.2.2` | `^7.0.2` |
| `@types/node` | `^20.11.5` | `^22.20.7` |
| ESLint 8 + plugins | yes | removed, replaced by `@biomejs/biome` `^2.6.9` |
| `mocha`, `should`, `@types/mocha` | yes | removed, replaced by `node:test` and `node:assert` |
| `npm audit` | 14 advisories | 0 |

Test result after step 3: 112 of 112 tests pass on Node 22.21, 24.18 and 26.13 with Redis 8.8.1.
