---
summary: Architecture of redis-sessions, a Node.js session store on Redis. Components, Redis data model, request flows, cache, expiry, tooling and known limits.
status: active
owner: Patrick Liess
updated: 2026-12-02
---

# Architecture: redis-sessions

## 1. Purpose

`redis-sessions` is a Node.js library (npm package) that keeps user sessions in Redis. It adds queries that a plain key-value session store does not have:

- all sessions of one user (`soid`), and kill them all (`killsoid`)
- all sessions of one app that were active in the last *n* seconds (`soapp`)
- the number of active users of one app (`activity`)

The data model in Redis is simple and documented. Other platforms (Python, PHP, Java, ...) can read the same sessions. The older companion projects [rest-sessions](https://github.com/smrchy/rest-sessions) (REST interface) and [connect-redis-sessions](https://www.npmjs.com/package/connect-redis-sessions) (Express middleware) use this model. Both do not work with version 4 or later.

## 2. Repository layout

| Path | Content |
|---|---|
| `src/index.ts` | Class `RedisSessions`: connections, public methods, Redis commands, wiper. Public exports and the CommonJS interop. |
| `src/app.ts` | `RedisSessionsApp`: helper for one app (`rs.app("myapp")`). |
| `src/types.ts` | Public types: `RedisSessionsOptions`, `Session`, `SetData`, `SessionDataShape`, `SessionValue`. |
| `src/errors.ts` | `RedisSessionsError` and the error messages. |
| `src/validation.ts` | Input validation (regexes, `ttl`, `deltaTime`, `d`). |
| `src/session.ts` | Session hash fields, `prepareSession` (Redis reply → session object, expiry check), `createToken`. |
| `src/cache.ts` | `SessionCache`: LRU cache with copies, entry time limit and protection against stale reads. |
| `src/client.ts` | node-redis client options, create and close a client. |
| `src/util.ts` | Small helpers (`omitKeys`, `splitAtFirstColon`, `now`). |
| `test/api.test.ts` | API tests. Each test uses its own app, so the tests do not depend on each other. Test clock instead of real waits. |
| `test/fixes.test.ts` | Regression tests for the findings of the code review. |
| `test/features.test.ts` | Tests for the features of 5.2 (own client, app helper, `await using`, `readyTimeout`, `expireMargin`, `wipeLock`). |
| `test/outage.test.ts` | Starts its own `redis-server`, stops it while the app runs and starts it again. |
| `test/helpers.ts` | Test clock, unique app names, Redis cleanup. |
| `dist/` | Build output of `src/` (`tsc -p tsconfig.json`). Not in Git. Goes into the npm package. |
| `dist-test/` | Build output of `src/` and `test/` for the tests, with source maps. Not in Git. |
| `_docs/redis_data_structure.md` | Description of the Redis keys. |
| `_docs/migration_*.md` | Migration guides (v3 → v4, v4 → v5). |
| `_docs/ai/` | AI-assisted reviews, analyses and plans. |
| `biome.json` | Lint and format rules (Biome 2). |
| `tsconfig.json` | Build of `src/`: CommonJS output, ES2023, strict options incl. `isolatedDeclarations`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `erasableSyntaxOnly`. |
| `tsconfig.test.json` | Build of `src/` and `test/` into `dist-test/`. |
| `.github/workflows/test.yml` | CI: lint, type check and tests on Node 22/24/26 with Redis 8, plus Redis 7.4 and Valkey 8. Coverage, outage test and package check. |
| `.github/workflows/release.yml` | Publishes to npm when a tag `v*` is pushed (trusted publishing, provenance). |

## 3. Runtime components

One `RedisSessions` instance has up to four parts. The cache and the subscriber exist only when `cachetime > 0`.

```mermaid
flowchart LR
    App["Host application"] -->|"create / get / set / kill ..."| RS["RedisSessions instance"]
    RS -.->|"'error' events"| App
    subgraph RS_parts["Inside one instance"]
        RS --> Main["Main client (node-redis)"]
        RS --> Wiper["Wiper timer (setInterval, every 'wipe' s)"]
        RS -.->|"cachetime > 0"| LRU["LRU cache (lru-cache)"]
        RS -.->|"cachetime > 0"| Sub["Subscriber client (node-redis)"]
        Sub -->|"delete entry"| LRU
    end
    Main -->|"commands, MULTI, PUBLISH"| Redis[("Redis")]
    Wiper --> Main
    Redis -->|"channel {ns}cache"| Sub
```

| Component | Job |
|---|---|
| Main client | Sends all commands. Most write paths use one `MULTI` block per operation. |
| Wiper timer | Deletes expired sessions. Each instance runs its own timer. `wipe: 0` turns it off. With `wipeLock`, only the instance that gets the lock wipes in an interval. |
| LRU cache | Keeps copies of `get()` results in process memory, max. `cachemax` entries. See section 7. |
| Subscriber client | Listens on the channel `{ns}cache`. Each message removes one entry from the LRU cache. |

`RedisSessions` extends `EventEmitter`. It emits `error` for errors of both clients and of the wiper.

### 3.1 Connection handling

```mermaid
stateDiagram-v2
    [*] --> Connecting: constructor calls connect()
    Connecting --> Ready: connected
    Connecting --> Connecting: error (emitted), node-redis tries again
    Ready --> Reconnecting: connection lost (error emitted)
    Reconnecting --> Ready: connected again
    Connecting --> Closed: quit() destroys the client
    Ready --> Closed: quit() closes the client
    Reconnecting --> Closed: quit() destroys the client
    Closed --> [*]
```

- The constructor creates the clients, adds an `error` listener to each, and starts `connect()` at once. It stores the promise (`toConnect`).
- Each public method calls `ready()`. It waits for the first connection. While Redis cannot be reached, the calls wait. With `readyTimeout`, they are rejected after that time (`RedisSessionsError`, code `connectionTimeout`).
- With the `client` option, redis-sessions uses that client. If it is not open, redis-sessions connects it. If somebody else connects it, redis-sessions waits for its `ready` event. The cache subscriber is a `duplicate()` of the client.
- The subscriber connects in the same way (`toSubscribe`). Methods that publish cache invalidations call `subscriberReady()`, so that no invalidation message gets lost.
- Errors go to the `error` listeners of the instance. Without a listener, they are ignored. node-redis connects again by itself.
- `quit()` stops the wiper, clears the cache and closes both clients (an own client from the `client` option is not closed; only the error listener of redis-sessions is removed from it). `Symbol.asyncDispose` calls `quit()`, for `await using`. A connected client is closed with `close()` (pending commands finish). A client that is not connected is destroyed, because a close would never end. Calls that still wait in `ready()` are then rejected with `The client is closed`.

### 3.2 Client options

`RedisSessionsOptions`:

| Option | Default | Meaning |
|---|---|---|
| `host`, `port` | `127.0.0.1`, `6379` | Redis address. Written into a copy of `options.socket`. Order: `host`/`port` option, then `options.socket.host`/`port`, then the defaults. |
| `options` | `{}` | node-redis `RedisClientOptions`. If `options.url` is set, it is used as given, and `host`/`port` are ignored. The object is not changed. |
| `namespace` | `rs` | Prefix for all keys and for the pub/sub channel. |
| `wipe` | `600` | Wiper interval in seconds. Minimum 10. `0` turns the wiper off. |
| `cachetime` | `0` | Cache time in seconds. `0` = no cache. |
| `cachemax` | `5000` | Maximum number of cached sessions. |
| `client` | — | Existing node-redis client (RESP2 or RESP3, default type mapping). `host`, `port` and `options` are then ignored. |
| `readyTimeout` | no limit | Max. time in ms that a call waits for the first connection. |
| `expireMargin` | off | Each write sets `EXPIRE ttl + expireMargin` on the session hash. |
| `wipeLock` | `false` | Only one instance per namespace wipes in each interval (lock key `{ns}wipelock`). |

## 4. Redis data model

`{ns}` is the namespace plus `:` (default `rs:`). `{app}` matches `[a-zA-Z0-9_-]{3,20}`. `{token}` is 64 characters from `[a-zA-Z0-9]`.

```mermaid
erDiagram
    SESSIONS_ZSET ||--o{ SESSION_HASH : "expiry index for"
    APP_SESSIONS_ZSET ||--o{ SESSION_HASH : "activity index for"
    USER_SET ||--o{ SESSION_HASH : "tokens of one id"
    APP_USERS_ZSET ||--o{ USER_SET : "one member per id"
```

| Key | Type | Member | Score | Job |
|---|---|---|---|---|
| `{ns}{app}:{token}` | Hash | — | — | The session data (see table below). |
| `{ns}{app}:_sessions` | Sorted set | `{token}:{id}` | Last access (Unix s) | `soapp`, `killall`. |
| `{ns}{app}:_users` | Sorted set | `{id}` | Last access (Unix s) | `activity`. |
| `{ns}{app}:us:{id}` | Set | `{token}` | — | `soid`, `killsoid`. |
| `{ns}SESSIONS` | Sorted set | `{app}:{token}:{id}` | Expiry time (Unix s) | Wiper. One set for all apps. |
| `{ns}cache` | Pub/sub channel | message `{app}:{token}` | — | Cache invalidation. |

Fields of the session hash:

| Field | Content |
|---|---|
| `id` | User id. 1 or more characters, any UTF-8 except line breaks. No length limit (compatible with 4.0.0). Can contain `:`. |
| `r` | Read counter. Incremented by each `get()` that goes to Redis. |
| `w` | Write counter. Incremented by each `set()`. |
| `ip` | IP address from `create()`. 1–39 characters. |
| `la` | Last access, Unix time in seconds. |
| `ttl` | Session timeout in seconds. For `no_resave` sessions: the remaining time at the last write. |
| `d` | Custom data as a JSON string. Flat object, values are string, number or boolean. |
| `no_resave` | `1` if the session must not be extended on access. |

Important: by default, the keys have no Redis `EXPIRE`. Only the wiper deletes expired sessions. This is deliberate: other clients extend sessions through this data model and do not know about an `EXPIRE` (code review M7). The opt-in option `expireMargin` sets an `EXPIRE` of `ttl + expireMargin` on the session hash at each write (create, get with stats update, set). The index entries stay until the wiper removes them.

With `wipeLock`, the key `{ns}wipelock` (string, `PX` = wipe interval − 1 s) holds the id of the instance that wipes in the current interval.

Members that contain the `id` (`{token}:{id}`, `{app}:{token}:{id}`) are split at the first `:` only. `app` and `token` never contain `:`.

## 5. Session lifecycle

### 5.1 Token

`_createToken()` makes random characters (alphabet `A–Y a–z 0–9`, without `Z`), then `Z`, then `Date.now()` in base 36. The token always has 64 characters: 55 random characters until 2059-05-25, then 54 (the time part gets 9 characters). The random characters come from `crypto.randomInt()`.

### 5.2 Expiry

- `idle = now - la`.
- A session is valid while `idle <= ttl`. `get()` returns `null` for an expired session, also when the wiper did not delete it yet.
- Each access (`get`, `set`) sets `la = now` (only when `idle > 1`) and moves the score in `{ns}SESSIONS` to `now + ttl`.
- `no_resave`: the session expires at `create time + ttl`. Each access stores the remaining time in `ttl` and `la = now` together, with the same `now` that was used for `idle`. `la + ttl` stays the same. The `SESSIONS` score is set to the same expiry time.

### 5.3 Wiper

Every `wipe` seconds, each instance reads all members of `{ns}SESSIONS` with score `<= now` and calls `_kill()` for each, in parallel batches of 100. With `wipeLock`, a wipe first tries `SET {ns}wipelock <instance id> NX PX`; if another instance holds the lock, this instance skips the interval. A wipe does not start while the last one still runs. Errors go to the `error` event. The timer is `unref()`-ed: it does not keep the process alive by itself.

## 6. Flows

### 6.1 `create`

1. Validate `app`, `id`, `ip`, `ttl`, `d`.
2. Make a token.
3. One `MULTI`: 3 × `ZADD` (`_sessions`, `_users`, `SESSIONS`), `SADD us:{id}`, `HSET` session hash.
4. Return `{ token }`.

### 6.2 `get`

```mermaid
sequenceDiagram
    participant App
    participant RS as RedisSessions
    participant LRU as LRU cache
    participant R as Redis
    App->>RS: get({ app, token })
    RS->>RS: validate app, token
    alt cache on and entry found
        RS->>LRU: get(app:token)
        LRU-->>RS: session
        RS-->>App: copy of session (r, idle are not updated)
    else no cache entry
        RS->>R: HMGET {ns}{app}:{token}
        R-->>RS: fields
        RS->>RS: build session, null if expired
        RS->>LRU: set(app:token, copy) for min(cachetime, ttl/2) when cache on
        RS->>R: MULTI: 3 x ZADD, HINCRBY r, HSET la (if idle > 1)
        RS-->>App: session
    end
```

### 6.3 `set`

1. Validate. Read the session with `get()` (no stats update, no cache).
2. Merge `d`: keys with `null` are removed, other keys are added or replaced, keys that are not in the request stay.
3. One `MULTI`: 3 × `ZADD`, `HINCRBY w`, `HSET la`, `HSET d` or `HDEL d`, and `PUBLISH {ns}cache` when the cache is on.
4. Return the updated session.

### 6.4 `kill`, `killsoid`, `killall`

```mermaid
sequenceDiagram
    participant App
    participant RS as RedisSessions
    participant R as Redis
    participant Sub as Subscribers (all instances)
    App->>RS: kill({ app, token })
    RS->>R: HMGET (via _get, no stats update)
    RS->>R: MULTI: ZREM _sessions, SREM us:{id}, ZREM SESSIONS, DEL hash, EXISTS us:{id}, PUBLISH {ns}cache
    R-->>Sub: message app:token
    Sub->>Sub: delete LRU entry
    alt us:{id} is empty
        RS->>R: ZREM _users id
    end
    RS-->>App: { kill: 0 or 1 }
```

- `killsoid` reads `us:{id}` and removes all tokens of the id in one `MULTI`.
- `killall` reads `_sessions` of the app and removes all sessions, user sets and index entries in one `MULTI`.

### 6.5 Queries

| Method | Redis access |
|---|---|
| `activity` | `ZCOUNT _users (now - deltaTime) +inf` |
| `soapp` | `ZRANGE _sessions +inf (now - deltaTime) BYSCORE REV`, then `HMGET` per session in one `MULTI` |
| `soid` | `SMEMBERS us:{id}`, then `HMGET` per session in one `MULTI` |

## 7. Cache

- The cache is local to each process. The pub/sub channel keeps the caches of all instances (same namespace) in sync for `set` and `kill*`.
- A cache hit does not go to Redis. `r`, `idle` and the expiry in Redis do not change.
- So an entry is kept for `min(cachetime, remaining ttl / 2)`. A session that is used at least every `ttl / 2` seconds is extended in Redis before it expires. A `no_resave` session is never returned from the cache after its expiry.
- The cache stores a copy, and each hit returns a new copy. A change by the caller does not change the cache.
- Messages that come while the subscriber is not connected are lost. The affected entries can then be stale for up to the entry time.
- Race protection: each Redis read that can write to the cache is registered per cache key (`pendingReads`). An invalidation message during the read marks the read as stale, and its result is not cached. So data that was read before a `set()` or `kill*()` cannot stay in the cache.

## 8. Validation rules

| Input | Rule | Error message |
|---|---|---|
| `app` | `^[\w-]{3,20}$` | `No app supplied` / `Invalid app format` |
| `id` | `^.+$` (same values as the 4.0.0 regex, linear run time) | `No id supplied` / `Invalid id format` |
| `ip` | `^.{1,39}$` | `No ip supplied` / `Invalid ip format` |
| `token` | `^[\dA-Za-z]{64}$` | `No token supplied` / `Invalid token format` |
| `ttl` | integer `>= 10`, default 7200 | `ttl must be a positive integer >= 10` |
| `deltaTime` | integer `>= 10` | `deltaTime must be a positive integer >= 10` |
| `d` | object, not array, at least 1 key, values string/number/boolean/null | `d must be an object`, `d must containt at least one key.`, `d.{key} has a forbidden type. ...` |

Validation errors are `RedisSessionsError` objects (extends `Error`). `name` and `code` are `missingParameter`, `invalidFormat` or `invalidValue`. `message` is the text in the table above.

## 9. TypeScript API

- `RedisSessions<SessionData>`: the generic types the `d` object.
- `set()` accepts `null` only for optional keys of `SessionData` (type `SetData<T>`).
- Exported types: `RedisSessionsOptions`, `Session<T>`, `SetData<T>`, `SessionDataShape`, `SessionValue`, `RedisSessionsErrorCode`, `RedisSessionsClient`, `RedisSessionsEvents`.
- Exported values: the class `RedisSessions` (default and named export), `RedisSessionsError`, `RedisSessionsApp`.
- The class extends `EventEmitter<RedisSessionsEvents>`: only the `error` event exists, and its listener gets an `Error`.
- `RedisSessionsClient` is `RedisClientType<any, any, any, any, any>`. node-redis client types are invariant in their generics, so a narrower type would reject normal clients in some consumer configurations (tested with `exactOptionalPropertyTypes` on and off).
- All public methods have explicit return types. `get()` still accepts the internal flags `_noupdate` and `_nocache` for compatibility (`@deprecated`). The module itself uses the private `_get()`.
- The output is CommonJS. `module.exports` is the class, and the class has the properties `default` (itself), `RedisSessionsError` and `__esModule`. So `require()`, `require().default`, and `import ... from` (TypeScript, bundlers, plain Node.js ESM) all give the class. The named import `{ RedisSessionsError }` works in all these forms.

## 10. Deployment notes

- More than one process can use the same Redis and namespace. All data is in Redis, and the cache is kept in sync with pub/sub.
- Each process runs its own wiper. The work is the same in each process. Use `wipe: 0` on all processes but one, if necessary.
- AWS Lambda and other short runs: call `quit()` at the end. The wiper possibly never runs there, so keep at least one long-running process with the wiper on.

## 11. Build, test and release

| Task | Command | Tool |
|---|---|---|
| Build | `npm run build` | TypeScript 7 (`tsc -p tsconfig.json`), output in `dist/` (cleaned first) |
| Type check | `npm run typecheck` | `tsc --noEmit -p tsconfig.test.json` (sources and tests) |
| Lint and format check | `npm run lint` | Biome 2 |
| Format | `npm run format` | Biome 2 |
| Test | `npm test` | Builds `dist-test/`, then `node --test` on `dist-test/test/**/*.test.js`. The test files run in parallel (namespaces `rstest` and `rstestfix`, own server for the outage test). Needs Redis on `127.0.0.1:6379`. The outage test is skipped without `redis-server`, except with `REQUIRE_REDIS_SERVER=1`. |
| Coverage | `npm run coverage` | Node test coverage on the TS sources (source maps). Minimum: 95 % lines, 90 % branches, 90 % functions. |
| Package check | `npm run check:package` | Builds `dist/`, then `publint` and `attw`. attw ignores `missing-export-equals` until 6.0 (ESM-only). |
| Publish | Push a tag `v*` | `release.yml`: tests, then `npm publish --provenance` with trusted publishing. `prepublishOnly` runs lint, tests and the package check (also for a manual `npm publish`). |

Runtime: Node.js 22 or later (`engines`). Development: Node 24 (`.nvmrc`). CI: Node 22, 24, 26 with Redis 8; Node 24 with Redis 7.4 and Valkey 8.

Runtime dependencies: `redis` (node-redis 6) and `lru-cache` 11.

## 12. Known limits and open findings

See [`_docs/ai/20261202_code review.md`](_docs/ai/20261202_code%20review.md) for all findings and their status. All critical, high and medium findings are fixed or partly fixed. Open items:

- No Redis `EXPIRE` on session keys by default. Without a running wiper, expired sessions stay in Redis (M7, deliberate). Opt-in: `expireMargin`.
- Each instance runs its own wiper by default (M7). Opt-in: `wipeLock`.
- The `id` length is not limited, for compatibility (H1).
- `ttl: 0` is accepted and there is no maximum `ttl` (L1). `ip` is limited to 39 characters (L3). `killall` uses one large `MULTI` (L4). `soid`/`soapp` do not return tokens (L8, deliberate). These stay for compatibility.
