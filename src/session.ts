import { randomInt } from "node:crypto";
import type { Session, SessionDataShape } from "./types";

// The fields of the session hash, in the order that `prepareSession` expects
export const SESSION_FIELDS: string[] = ["id", "r", "w", "ttl", "d", "la", "ip", "no_resave"];

// Takes the reply of HMGET (fields in the order of SESSION_FIELDS) and builds the session object.
// Returns null if the session does not exist or is expired at `now`.
export function prepareSession<T extends SessionDataShape>(fields: (string | null | undefined)[], now: number): Session<T> | null {
	const [id, r, w, ttl, d, la, ip, noResave] = fields;
	if (id === null || id === undefined) {
		return null;
	}
	// Create the return object
	const o: Session<T> = {
		id: id.toString(),
		r: Number(r),
		w: Number(w),
		ttl: Number(ttl),
		idle: now - Number(la),
		ip: `${ip}`,
	};
	// Oh wait. If o.ttl < o.idle we need to bail out.
	if (o.ttl < o.idle) {
		return null;
	}
	// Support for `no_resave` #36
	if (noResave === "1") {
		o.no_resave = true;
		o.ttl = o.ttl - o.idle;
	}
	// Parse the content of `d`
	if (d) {
		o.d = JSON.parse(d);
	}
	return o;
}

// Makes a new session token with 64 chars: random chars, then "Z", then the current time in ms (base 36).
export function createToken(): string {
	const time = Date.now().toString(36);
	// The token always has 64 chars: 55 random chars until 2059, then 54 (the time part gets 9 chars)
	const randomLength = 64 - 1 - time.length;
	let t = "";
	// Note we don't use Z as a valid character here
	const possible = "ABCDEFGHIJKLMNOPQRSTUVWXYabcdefghijklmnopqrstuvwxyz0123456789";
	for (let i = 0; i < randomLength; i++) {
		// Cryptographically secure and without modulo bias
		t += possible.charAt(randomInt(possible.length));
	}
	return `${t}Z${time}`;
}
