# Migration from v4 to v5

> The API of v5 is the same as v4. For most users, the update is only `npm install redis-sessions@5`.

## Requirements

| | v4 | v5 |
|---|---|---|
| Node.js | 16 or later | **22 or later** |
| node-redis (dependency `redis`) | 4.x | **6.x** |

## Checklist

1. Use Node.js 22 or later.
2. If you give the `options` parameter: check it against the [node-redis 6 client options](https://github.com/redis/node-redis/blob/master/docs/client-configuration.md). TypeScript shows the changes at compile time.
3. If you import files from inside the package (for example `redis-sessions/dist/index.js`): import `redis-sessions` instead. The `exports` field of `package.json` blocks deep imports.
4. Optional: attach an `error` listener (see below).

You do not need to change your code for anything else. Data in Redis stays the same.

## Things that work better without code changes

* **Redis connection errors do not stop the process anymore.** In v4 an error on the Redis connection (restart, failover, network) stopped the Node.js process. In v5 the module connects again by itself. To see the errors, attach a listener:

  ```typescript
  rs.on("error", (err) => {
    console.error("redis-sessions:", err.message);
  });
  ```

* **`quit()` closes all connections.** With the cache on, the process can now stop after `quit()`.
* **`require("redis-sessions")` gives the class.** `require("redis-sessions").default` still works.
* **Validation errors are `RedisSessionsError` objects.** `name` and `message` are the same as in v4. The new `code` field has the same value as `name`.

See the [CHANGELOG](../CHANGELOG.md) for the full list.

## Rolling update

v4 and v5 use the same Redis data structure. Processes with v4 and v5 can use the same Redis and the same namespace at the same time. You can update one service after the other.
