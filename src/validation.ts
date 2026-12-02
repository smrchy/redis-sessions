import { createError } from "./errors";
import { isObjectLike } from "./util";

// The input that `validate` checks
export type ValidationInput = {
	app: string;
	token?: string | undefined;
	id?: string | undefined;
	ip?: string | undefined;
	ttl?: number | undefined;
	no_resave?: boolean | undefined;
	d?: Record<string, string | number | boolean | null> | undefined;
	deltaTime?: number | undefined;
};

export type ValidationItem = "app" | "id" | "ip" | "token" | "ttl" | "no_resave" | "deltaTime" | "d";

// Validation regex used by validate
const VALID: Record<"app" | "id" | "ip" | "token", RegExp> = {
	app: /^([\w-]){3,20}$/,
	// Same accepted values as the old regex `/^(.*?){1,128}$/`: 1 or more chars, no line breaks.
	// The old regex did not limit the length and had exponential run time (ReDoS). This one is linear.
	id: /^.+$/,
	ip: /^.{1,39}$/,
	token: /^([\dA-Za-z]){64}$/,
};

// Throws a RedisSessionsError if the user input does not follow the rules
export function validate(o: ValidationInput, items: ValidationItem[]): void {
	for (const item of items) {
		switch (item) {
			case "app":
			case "id":
			case "ip":
			case "token": {
				const value = o[item];
				if (!value) {
					throw createError("missingParameter", { item: item });
				}
				if (!VALID[item].test(value)) {
					throw createError("invalidFormat", { item: item });
				}
				break;
			}
			case "ttl": {
				const ttl = Number.parseInt(o.ttl ? `${o.ttl}` : "7200", 10);
				if (Number.isNaN(ttl) || ttl < 10) {
					throw createError("invalidValue", { msg: "ttl must be a positive integer >= 10" });
				}
				break;
			}
			case "no_resave": {
				break;
			}
			case "deltaTime": {
				const dt = Number.parseInt(`${o[item]}`, 10);
				if (Number.isNaN(dt) || dt < 10) {
					throw createError("invalidValue", { msg: "deltaTime must be a positive integer >= 10" });
				}
				break;
			}
			case "d": {
				const d = o.d;
				if (!d) {
					throw createError("missingParameter", { item: item });
				}
				if (!isObjectLike(d) || Array.isArray(d)) {
					throw createError("invalidValue", { msg: "d must be an object" });
				}
				const keys = Object.keys(d);
				if (keys.length === 0) {
					throw createError("invalidValue", { msg: "d must containt at least one key." });
				}
				// Check if every key is either a boolean, string or a number
				for (const e of keys) {
					const value: unknown = d[e];
					if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean" && value !== null) {
						throw createError("invalidValue", {
							msg: `d.${e} has a forbidden type. Only strings, numbers, boolean and null are allowed.`,
						});
					}
				}
				break;
			}
		}
	}
}
