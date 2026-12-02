# Redis Data Structure

All keys start with the namespace and a colon. The namespace is set with the `namespace` option (default: `rs`), so the default prefix is `rs:`. The examples below use `{ns}` for this prefix.

`{app}` matches `[a-zA-Z0-9_-]{3,20}`. `{token}` is 64 characters from `[a-zA-Z0-9]`. `{id}` is 1 or more characters, any UTF-8 except line breaks. An `{id}` can contain `:`. `{app}` and `{token}` never contain `:`, so a member that contains the `{id}` is split at the first `:` only (after `{app}:` for `{ns}SESSIONS`).

The keys have no Redis `EXPIRE`. The wiper of redis-sessions deletes expired sessions (see `{ns}SESSIONS`).


## {ns}{app}:{token} *HASH*

This hash keeps all data for a single session.

**FIELDS**
* `id`: The user id
* `r`: Incremental read counter
* `w`: Incremental write counter
* `d`: Data object (contains a JSON object). Not present when the session has no data.
* `ip`: IP address from `create`
* `la`: Last activity (unix timestamp in seconds)
* `ttl`: Session timeout in seconds (set on creation). For `no_resave` sessions: the remaining time at the last activity `la`.
* `no_resave`: `1` if the session must not be extended on access. Not present for other sessions.

A session is valid while `now - la <= ttl`.


## {ns}{app}:_sessions *ZSET*

A sorted set of all sessions of a single app

**SCORE** Last activity (unix timestamp)

**MEMBER** The `{token}:{id}`


## {ns}{app}:us:{id} *SET*

A set that contains all session tokens a unique user id has.
Members will be added on *create* operations and removed on *kill* operations.

**MEMBER** The `{token}`


## {ns}{app}:_users *ZSET*

A sorted set of all unique users ids of a single app

**SCORE** Last activity (unix timestamp)

**MEMBER** The `{id}`


## {ns}SESSIONS *ZSET*

A sorted set of all sessions across all apps. This is used to figure out which sessions need to be flushed.

**SCORE** Kill time (unix timestamp). This is the time after which a session is invalid.

**MEMBER** `{app}:{token}:{id}`


## {ns}cache *PUB/SUB CHANNEL*

Only used when the `cachetime` option is set. `set` and all `kill*` methods publish one message for each changed session. Each instance with a cache listens on this channel and removes the session from its in-memory cache.

**MESSAGE** `{app}:{token}`
