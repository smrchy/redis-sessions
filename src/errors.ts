/**
 * Error codes:
 * - `missingParameter`, `invalidFormat`, `invalidValue`: invalid input.
 * - `connectionTimeout`: no connection to Redis within `readyTimeout`.
 */
export type RedisSessionsErrorCode = "missingParameter" | "invalidFormat" | "invalidValue" | "connectionTimeout";

/** Error of redis-sessions. `name` and `code` are the error code, `message` is the text for humans. */
export class RedisSessionsError extends Error {
	public readonly code: RedisSessionsErrorCode;

	constructor(code: RedisSessionsErrorCode, message: string) {
		super(message);
		// Same `name` as the plain `Error` of 4.0.0. The stack header is then also the same: "<code>: <message>".
		this.name = code;
		this.code = code;
	}
}

// Returns a new error with a message for humans
export function createError(code: RedisSessionsErrorCode, data: { item: string } | { msg: string }): RedisSessionsError {
	if ("msg" in data) {
		return new RedisSessionsError(code, data.msg);
	}
	if (code === "missingParameter") {
		return new RedisSessionsError(code, `No ${data.item} supplied`);
	}
	return new RedisSessionsError(code, `Invalid ${data.item} format`);
}
