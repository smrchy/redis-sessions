# Redis Sessions 
[![Redis-Sessions](https://nodei.co/npm/redis-sessions.png?downloads=true&stars=true)](https://nodei.co/npm/redis-sessions/)


This is a Node.js module to keep sessions in a Redis datastore and add some useful methods.

The main purpose of this module is to generalize sessions across application server platforms. We use nginx reverse proxy to route parts of a website to a Node.js server and other parts could be Python, Ruby, .net, PHP, Coldfusion or Java servers. All servers can use the same sessions, because the [Redis data structure](./_docs/redis_data_structure.md) is simple and documented.

## Upgrade notes

* **4.x → 5.0:** the API does not change. Node.js 22 or later is necessary, and the `options` parameter uses the types of node-redis 6. Version 4.x and 5.0 can use the same Redis at the same time. See the [migration guide](./_docs/migration_v4_to_v5.md).
* **3.x → 4.0:** callbacks were replaced by promises (async/await). See the [migration guide](./_docs/migration_v3_to_v4.md).

## Installation

`npm install redis-sessions`

Requirements: Node.js 22 or later and a Redis server.

### Import

All these forms give the `RedisSessions` class:

```javascript
// TypeScript, a bundler, or a plain Node.js ES module
import RedisSessions from "redis-sessions";

// CommonJS
const RedisSessions = require("redis-sessions");

// The 4.0.0 form still works
const RedisSessions = require("redis-sessions").default;

// Named export
import { RedisSessions } from "redis-sessions";
```

### Redis connection errors

`RedisSessions` is an `EventEmitter`. Errors of the Redis connections and of the cleanup of expired sessions go to the `error` event. The connection is opened again automatically.

```javascript
rs.on("error", (err) => {
  console.error("redis-sessions:", err.message);
});
```

If no `error` listener is attached, the errors are ignored. They do not stop the process. Calls that are made while Redis is not reachable wait until the connection is back.

### Validation errors

Invalid parameters reject the promise with a `RedisSessionsError` (extends `Error`). `name` and `code` are `missingParameter`, `invalidFormat` or `invalidValue`. The code `connectionTimeout` is used with the `readyTimeout` option.

```javascript
import RedisSessions, { RedisSessionsError } from "redis-sessions";

try {
  await rs.get({ app: rsapp, token: "invalid" });
} catch (err) {
  if (err instanceof RedisSessionsError) {
    console.log(err.code, err.message); // "invalidFormat" "Invalid token format"
  }
}
```

## Basics

* Every session belongs to an app (e.g. `webapp`, `app_cust123`).
* `create`: A session is created by supplying the app and an id (usually the unique id of the user). A token will be returned.
* `get`: A session is queried with the app and token. This will refresh the `ttl` (timeout) of a session.
* `set`: Additional data (key/value) can be stored in the session.
* `kill`: A session can be killed with the app and token.
* `killall`: All sessions of an app can be killed.

## Additional methods

* `activity`: Get the number of active users (unique ids) of an app within the last *n* seconds.
* `soid`: Get all sessions of a single id.
* `killsoid`: Kill all sessions that belong to a single id. E.g. log out user123 on all devices.
* `soapp`: Get an array of all sessions of an app which were active within the last *n* seconds.
* Automatic cleanup of old sessions.

## Performance

Measured with Redis 8.8 on the same machine (Apple M5 Max, Node.js 24, 2026-12). Median of 6 runs, all requests sent in parallel:

* Creates 1000 sessions in around 22 ms.
* Gets those 1000 sessions in around 11 ms (around 2 ms from the cache).
* Removes those 1000 sessions with `killall` in around 5 ms.

## Cache (optional setting)

Modern apps might also use a lot of requests while a user is active. This results in a lot of Redis requests to look up sessions. What's faster than an in-memory cache in Redis? An in-memory cache right in your app! 
When you enable caching you can speed up session lookups by a lot. Consider the following before you enable it:

### How does the cache work

* The reply to the `get()` method will be cached for the time specified in the `cachetime` option, but for max. half of the remaining session `ttl`. A session that is in use is then extended in Redis before it expires.
* Every `set()` or `kill*` method removes the changed sessions from the cache of all instances (Redis pub/sub).
* The `idle` and `r` keys that will be returned will not change for cached sessions.
* `get()` returns a copy of the cached session. A change of the returned object does not change the cache.

### What would be a good value for the `cachetime` option?

If your sessions last for 24h and the average user-session is 20m. You might as well set the `cachetime` to around 30m.
Consider the size of your session object that has to be kept in memory. Setting the `cachetime` lower is ok. Because after all it just takes a quick Redis request to fill your cache again.

## Use in Node.js

### Initialize redis-sessions

```typescript
import RedisSessions from "redis-sessions";
//
// Parameters for RedisSessions:
//
// e.g. const rs = new RedisSessions({ host: "192.168.0.20" });
//
// `port`: *optional* Default: `6379`. The Redis port.
// `host`, *optional* Default: `127.0.0.1`. The Redis host.
// `options`, *optional* Default: {}. Additional options. See: https://github.com/redis/node-redis/blob/master/docs/client-configuration.md
//    `options.url` wins over `host`/`port`. `options.socket.host`/`port` are used when `host`/`port` are not given.
// `namespace`: *optional* Default: `rs`. The namespace prefix for all Redis keys used by this module.
// `wipe`: *optional* Default: `600`. The interval in seconds after which expired sessions are wiped. Values below `10` are set to `10`. Set to `0` to disable.
// `cachetime` (Number) *optional* Default: `0`. Number of seconds to cache sessions in memory. `0` = no cache.
// `cachemax` (Number) *optional* Default: `5000`. Maximum number of sessions stored in the cache.
// `client` *optional* Use an existing node-redis client (see "Use your own Redis client").
// `readyTimeout` (Number) *optional* Max. time in ms that a call waits for the first connection. Default: no limit.
// `expireMargin` (Number) *optional* Sets a Redis EXPIRE of `ttl + expireMargin` seconds on each session. Default: off.
// `wipeLock` (Boolean) *optional* Only one instance per namespace runs the cleanup in each interval. Default: `false`.
const rs = new RedisSessions<{
  foo: string;
  unread_msgs?: number;
  last_action?: string;
  birthday?: string;
}>();

const rsapp = "myapp";
```

### Create a session

Parameters:

* `app` (String) The app id (namespace) for this session.
* `id` (String) The user id of this user. 1 or more characters, no line breaks. Note: There can be multiple sessions for the same user id, for example if the user uses multiple client devices.
* `ip` (String) IP address of the user, 1–39 characters. This is used to show all ips from which the user is logged in.
* `ttl` (Number) *optional* The "Time-To-Live" for the session in seconds, 10 or more. Default: 7200.
* `d` (Object) *optional* Additional data to set for this session (see the "set" method). Default: no data.
* `no_resave` (Boolean) *optional* If set to `true` the session will not be refreshed on session use. Instead it will run out exactly after the defined `ttl`. Default: `false`

```javascript

// Set a session for `user1001`

const resp = await rs.create({
  app: rsapp,
  id: "user1001",
  ip: "192.168.22.58",
  ttl: 3600,
  d: { 
    foo: "bar",
    unread_msgs: 34
  }
  });
  // resp should be something like 
  // {token: "r30kKwv3sA6ExrJ9OmLSm4Wo3nt9MQA1yG94wn6ByFbNrVWhcwAyOM7Zhfxqh8fe"}

```

Notes:

* You might want to store this token in a cookie / localStorage / sessionStorage.
* As long as the `ttl` is not reached this token can be used to get the session object for this user.
* Remember that a user (`user1001` in this case) might have other sessions.  
* If you want to limit the number of sessions a user might have you can use the `soid` (sessions of id) method to find other sessions of this user or the `killsoid` (Kill sessions of id) method to kill his other sessions first.

### Update and add some more data to an existing session

```javascript
const resp = await rs.set({
  app: rsapp,
  token: "r30kKwv3sA6ExrJ9OmLSm4Wo3nt9MQA1yG94wn6ByFbNrVWhcwAyOM7Zhfxqh8fe",
  d: {
    unread_msgs: 12,
    last_action: "/read/news",
    birthday: "2013-08-13"
  }});
  /*
  resp contains the session with the new values:

  {
    "id":"user1001",
    "r": 1,
    "w": 2,
    "idle": 1,
    "ttl": 7200, 
    "d":{
      "foo": "bar",
      "unread_msgs": 12,
      "last_action": "/read/news",
      "birthday": "2013-08-13"
    }
  }
  */
```

Note: The key `foo` that we didn't supply in the `set` command will not be touched. See **Set/Update/Delete** details for details on how to remove keys.

### Get a session for a token

```javascript
const resp= await rs.get({
  app: rsapp,
  token: "r30kKwv3sA6ExrJ9OmLSm4Wo3nt9MQA1yG94wn6ByFbNrVWhcwAyOM7Zhfxqh8fe"});
  /*
  resp contains the session:

  {  
    "id":"user1001",
    "r": 2,  // The number of reads on this token
    "w": 2,  // The number of writes on this token
    "idle": 21,  // The idle time in seconds.
    "ttl": 7200, // Timeout after 7200 seconds idle time
    "d":{
      "foo": "bar",
      "unread_msgs": 12,
      "last_action": "/read/news",
      "birthday": "2013-08-13"
    }
  }

  */
```

### Set/Update/Delete

Set/Update/Delete parameters by supplying app, token and some data `d`.  
The `d` object contains a simple key/value list where values  
can be string, number, boolean or null.  
To remove keys set them to `null`, **keys that are not supplied will not be touched.**  

```javascript

const resp = await rs.set({
  app: rsapp,
  token: "r30kKwv3sA6ExrJ9OmLSm4Wo3nt9MQA1yG94wn6ByFbNrVWhcwAyOM7Zhfxqh8fe",
  d: {
      "unread_msgs": null,
      "last_action": "/read/msg/2121"
  }});
  /*
  resp contains the session with modified values:

  {
    "id":"user1001",
    "r": 2,
    "w": 3,
    "idle": 1,
    "ttl": 7200, 
    "d":{
      "last_action": "/read/msg/2121",
      "birthday": "2013-08-13",
      "foo": "bar"
    }
  }
  */
```

### Kill

Kill a single session by supplying app and token:

```javascript

const resp = await rs.kill({
  app: rsapp,
  token: "r30kKwv3sA6ExrJ9OmLSm4Wo3nt9MQA1yG94wn6ByFbNrVWhcwAyOM7Zhfxqh8fe"});
  /*
  resp contains the result:

  {kill: 1}
  */
```

Note: If `{kill: 0}` is returned the session was not found.


### Activity

Query the number of active users within the last 10 minutes (600 seconds).
Note: Multiple sessions from the same user id are counted as one.

```javascript

const resp = await rs.activity({
  app: rsapp,
  deltaTime: 600
  });
  /*
  resp contains the activity:

  {activity: 12}
  */
```

### Sessions of App

Get all sessions of an app that were active within the last 10 minutes (600 seconds). Note: this can return a lot of data.

```javascript

const resp = await rs.soapp({
  app: rsapp,
  deltaTime: 600
  });
  /*
  resp contains the sessions:

  {
    sessions: [
      {
        id: 'someuser123',
        r: 1,
        w: 1,
        ttl: 30,
        idle: 0,
        ip: '127.0.0.2'
      },
      {
        id: 'anotheruser456',
        r: 4,
        w: 2,
        ttl: 7200,
        idle: 24,
        ip: '127.0.0.1'
      }
    ]
  }
  */
```

### Sessions of Id

Get all sessions within an app that belong to a single id. This would be all sessions of a single user who is logged in on different browsers / devices.

```javascript

const resp = await rs.soid({
  app: rsapp,
  id: "bulkuser_999"
  });
  /*
  resp contains the sessions:

  {
    sessions: [
      {
        id: 'bulkuser_999',
        r: 1,
        w: 1,
        ttl: 30,
        idle: 0,
        ip: '127.0.0.2'
      },
      {
        id: 'bulkuser_999',
        r: 1,
        w: 1,
        ttl: 7200,
        idle: 0,
        ip: '127.0.0.1'
      }
    ]
  }
  */
```

### Kill all sessions of an id

Kill all sessions of an id within an app:

```javascript

const resp = await rs.killsoid({app: rsapp, id: 'bulkuser_999'});
  /*
  resp contains the result:

  {kill: 2} // The amount of sessions that were killed
  */
```

### Killall

Kill all sessions of an app:

```javascript

const resp = await rs.killall({app: rsapp});
  /*
  resp contains the result:

  {kill: 12} // The amount of sessions that were killed
  */
```

### Ping

Ping the Redis server

```javascript

const resp = await rs.ping();
  /*
  resp contains the result:

  "PONG"
  */
```

### Quit

Close the Redis connections, stop the cleanup of expired sessions and clear the cache. Call it at the end of a short run, for example in AWS Lambda. After `quit()` the Node.js process can stop.

```javascript

await rs.quit();
```

With `await using`, `quit()` is called automatically at the end of the block:

```typescript
{
  await using rs = new RedisSessions();
  await rs.ping();
} // connections are closed here
```

### Sessions of one app

`rs.app()` returns a helper with the same methods, without the `app` parameter:

```typescript
const sessions = rs.app("myapp");

const { token } = await sessions.create({ id: "user1001", ip: "192.168.22.58" });
const session = await sessions.get({ token });
await sessions.set({ token, d: { unread_msgs: 3 } });
await sessions.killsoid({ id: "user1001" });
```

### Use your own Redis client

Give an existing [node-redis](https://github.com/redis/node-redis) client with the `client` option, for example to share a connection or to use special connection settings. If the client is not connected, redis-sessions connects it. `quit()` does not close your client. With the cache on, redis-sessions uses a duplicate of your client for the cache messages and closes this duplicate in `quit()`.

```typescript
import { createClient } from "redis";

const client = createClient({ url: "rediss://redis.example.com:6380" });
const rs = new RedisSessions({ client });
```

The client must use the default type mapping (strings, not buffers). RESP2 and RESP3 are both supported.

### More options

* **`readyTimeout`**: by default, calls wait until Redis is reachable. With `readyTimeout: 5000`, a call is rejected after 5 s without a connection, with a `RedisSessionsError` (code `connectionTimeout`).
* **`wipeLock`**: by default, each instance runs its own cleanup of expired sessions. With `wipeLock: true`, only one instance per namespace runs it in each interval (Redis key `{namespace}:wipelock`).
* **`expireMargin`**: by default, only the cleanup deletes expired sessions. With `expireMargin: 3600`, each session hash also gets a Redis `EXPIRE` of `ttl + 3600` seconds. This helps if no instance runs the cleanup. Do not use it if other clients (for example other platforms) extend sessions in Redis, because they do not refresh the `EXPIRE`.

## Tests

The tests need a Redis server on `127.0.0.1:6379`. They use the namespaces `rstest` and `rstestfix` and do not touch other keys. The outage test starts its own `redis-server` on a free port; it is skipped if `redis-server` is not installed.

```bash
npm test              # builds to dist-test/ and runs the tests with node:test
npm run coverage      # tests with a coverage report and minimum values
npm run lint          # Biome lint and format check
npm run typecheck     # TypeScript check of sources and tests
npm run check:package # publint and arethetypeswrong on the built package
```

## TypeScript pitfalls

* If you do not give a `d` object in `create` and only set some keys with `set`, `get` can return a session whose `d` object does not have all properties of the type.
* `set` lets you delete (set to `null`) only optional keys of the type.
* If you use `Record<string, ...>` as the generic type, you cannot delete properties with `set`. If you do not have a more specific type, use `any` and cast the returned objects.
* An empty `d` object (`{}`) is rejected at runtime, also when the type allows it (a type with only optional keys, or an empty type).

## CHANGELOG

See [CHANGELOG.md](https://github.com/smrchy/redis-sessions/blob/master/CHANGELOG.md)


## More Node.js and Redis projects?

Check out my projects which are based on Node.js and Redis as a datastore:

### [RSMQ: Really Simple Message Queue](https://github.com/smrchy/rsmq)

If you run a Redis server and currently use Amazon SQS or a similar message queue you might as well use this fast little replacement. **Using a shared Redis server multiple Node.js processes can send / receive messages.**

* Lightweight: **Just Redis**. Every client can send and receive messages via a shared Redis server. 
* Guaranteed **delivery of a message to exactly one recipient** within a messages visibility timeout.
* No security: **Like memcached**. Only for internal use in trusted environments.
* Similar to Amazon SQS (with some differences)
* Optional **RESTful interface** via [REST-rsmq](https://github.com/smrchy/rest-rsmq)
* [and more...](https://github.com/smrchy/rsmq)


## The MIT License (MIT)

Copyright © 2013 Patrick Liess, http://www.tcs.de

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the “Software”), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED “AS IS”, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
