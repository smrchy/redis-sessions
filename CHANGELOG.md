# CHANGELOG

## Unreleased (planned: 5.2.0)

New features. All of them are additive or opt-in. Without the new options, the behavior is the same as in 5.1.

* `rs.app("myapp")` returns a helper with the same methods, without the `app` parameter.
* `client` option: use an existing node-redis client (RESP2 or RESP3). `quit()` does not close it.
* `await using rs = new RedisSessions()` closes the connections at the end of the block (`Symbol.asyncDispose`).
* `readyTimeout` option: max. time that a call waits for the first connection. New error code `connectionTimeout`.
* `expireMargin` option: Redis `EXPIRE` on the session hashes as a safety net. Default: off.
* `wipeLock` option: only one instance per namespace runs the cleanup in each interval. Default: off.
* Named export `RedisSessions` (next to the default export), and `RedisSessionsApp`.
* Typed events: `rs.on("error", (err) => …)` is type-checked (`RedisSessionsEvents`).
* TSDoc comments on the full public API, for better hints in the editor.
* New exported types: `RedisSessionsClient`, `RedisSessionsEvents`.

## 5.1.0

Base work for the next versions. No change in behavior.

* The source code is split into modules under `src/`. The npm package contains the compiled modules in `dist/`. The entry point and all import forms stay the same.
* Stricter TypeScript settings (`isolatedDeclarations`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `erasableSyntaxOnly`).
* The option types accept `undefined` explicitly (`ttl?: number | undefined`). This helps projects that use `exactOptionalPropertyTypes`.
* New exported types: `SessionDataShape`, `SessionValue`, `SetData`.
* Tests: each test uses its own data, a test clock replaces the real waits (the suite runs in about 1.5 s instead of 18 s), and a new outage test stops and starts a real `redis-server`.
* CI: coverage minimum, outage test, Redis 7.4 and Valkey 8, `publint` and `@arethetypeswrong/cli`.
* Release workflow: a pushed version tag publishes to npm with trusted publishing and provenance.

## 5.0.0

Dependency and tooling refresh, plus fixes from a code review (`_docs/ai/20261202_code review.md`).
The public API and the Redis data format do not change. Version 4.0.0 and this version can use the same Redis at the same time.

### Fixes

* Redis connection errors do not stop the process anymore. `RedisSessions` is now an `EventEmitter`: attach `rs.on("error", ...)` to see the errors. The connection is opened again automatically.
* Session tokens come from `crypto.randomInt()` instead of `Math.random()`. The token format does not change.
* The `id` validation has linear run time (the old regex had exponential run time, ReDoS). It accepts the same values as before.
* An `id` that contains `:` is now removed completely by `killall()` and by the cleanup of expired sessions. Entries that older versions left in Redis are removed by the next cleanup.
* `quit()` also closes the cache subscriber and clears the cache. The process can stop after `quit()`.
* `kill()` does not update the stats of the session before it deletes it.
* `set()` returns the correct write counter `w` for `no_resave` sessions.
* `no_resave` sessions do not lose time anymore when they are used more than once in the same second.
* `options.socket.host` and `options.socket.port` are used when the `host` and `port` options are not given.
* `get()` returns a copy of a cached session. A cache entry is kept for max. half of the remaining session `ttl`.
* The cleanup of expired sessions catches its errors, does not overlap, and deletes in parallel batches.
* `killsoid()` counts the deleted sessions correctly when the cache is on.
* `require("redis-sessions")` now gives the class. `require("redis-sessions").default` still works.
* `create()` does not change the options object of the caller anymore.
* All public methods have explicit return types. The internal `get()` flags `_noupdate` and `_nocache` are deprecated (they still work).
* Validation errors are now `RedisSessionsError` objects (extends `Error`) with the same `name` and `message` as before, plus a `code` field. `RedisSessionsError` is a named export.
* Tokens keep 64 characters also after 2059-05-25 (the random part gets 1 character shorter when the time part gets 1 character longer).
* A cache race is fixed: data that was read from Redis before a `set()` or `kill*()` of the same session is not written to the cache anymore.
* The timer of the cleanup of expired sessions does not keep the process alive by itself.

### Refresh

* !!! BREAKING CHANGES !!!
* Node.js 22 or later is necessary (Node 16, 18 and 20 are end of life).
* Updated `redis` (node-redis) from 4 to ^6.4.0. The `options` constructor parameter uses the `RedisClientOptions` type of node-redis 6.
* Added an `exports` field to `package.json`. Deep imports such as `redis-sessions/dist/index.js` are not possible anymore.
* Updated `lru-cache` to ^11.5.4.
* Removed the `lodash` dependency. The installed lodash version had a prototype pollution advisory (GHSA-xxjr-mmjv-4gpg) in `_.omit`.
* `kill()` and `killall()` now have the return type `{ kill: number }`. Before, the type was an internal node-redis type. The value is the same.
* The constructor does not change the `options` object of the caller anymore.
* `quit()` uses `close()` of node-redis. `quit()` of node-redis is deprecated.
* New regression tests in `test/fixes.ts`.
* Tooling: TypeScript 7, Biome 2 instead of ESLint, `node:test` and `node:assert` instead of mocha and should.
* The npm package contains only `dist/index.js`, `dist/index.d.ts` and the docs (`files` allow list).
* `npm publish` now runs lint, build and the tests first.
* The tests use the Redis namespace `rstest`.
* Added a GitHub Actions workflow that tests on Node 22, 24 and 26 with Redis 8.

## 4.0.0
* !!! BREAKING CHANGES !!!
* Added typescript and type definitions
* Updated redis to ^4.6.11
* Updated lodash to ^4.17.21
* Updated Node to 16+
* Switched from node-cache to lru-cache
* Switched from callbacks to async/await

## 3.0.0

* Dropped support for Node 4 and Node 6
* Added test support for Node 12
* Updated all dependencies
* Added LICENSE.md file

## 2.1.0

* Feature: New `cachetime` option to cache the responses for `get()`. (Issue #38) 
* Updated docs and tests

## 2.0.3

* Removed `hiredis` from optional dependencies for better Node 10 compatibility.
* Issue #35 Clear wipe interval on quit()

## 2.0.2

* Updated lodash to ^4.17.11

## 2.0.0

* Added the optional `no_resave` parameter for the `create` method. (see docs)
* Updated dependencies, Cleaned up code.
* Added higher timeouts for mocha tests to test the `no_resave` functionality.
* Added Travis tests for Node 10

## 1.3.0

* Issue #33 Allow up to 128 charactes (from 64) and all UTF-8 characters as `id`. This lets you store for example emails as id.
* Travis tests for Node 8 added.

## 1.2.0

* Allow options.url with Redis options object. #31 Thanks to @cristiangraz

## 1.1.0

* Travis tests for Node 4 and 6. Should fix Travis build errors.
* Added `ping` method.

## 1.0.6

* Removed callback for `quit` method.

## 1.0.5

* Added `quit` method for use with AWS Lambda

## 1.0.4 

* Upped Redis dependencies

## 1.0.3

* Fixed typo

## 1.0.2

* Fixed possible memory leak in wipe functions

## 1.0.1

* Modified docs to make it clear that TTL is specified in seconds
* Introduced `wipe: 0` in options to disable wiping of expired sessions

## 1.0.0

* Use lodash 4.0.0

## 0.5.3

* Travis tests for Node 4.2 LTS

## 0.5.2

* Remove Travis tests for iojs. Added Travis tests for Node 5.0

## 0.5.1

* Remove Travis tests for Node 0.8.0

## 0.5.0

* Added Travis tests for Node 4.0

## 0.3.9

* Fixed #14 - Typo in README.md example. Thanks @odirus and @codeName007

## 0.3.8

* Removed debug message when wiping timed out sessions.

## 0.3.7 

* Switched from underscore to lodash

## 0.3.6

* Allow `d` parameter on create.
* Updated docs.
* Added tests for `d` on create feature.

## 0.3.3

 * Redis connection events

## 0.3.2

* Make `hiredis` optional. #5

## 0.3.1

* Added support for [https://github.com/mranney/node_redis#rediscreateclientport-host-options](redis.createClient) `options` object.
* Added docs for `client` option to supply an already connected Redis object to **redis-sessions**