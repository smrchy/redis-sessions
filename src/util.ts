// Returns a copy of `obj` without the given keys. Keys are used literally, never as paths.
export function omitKeys<T extends object>(obj: T, keys: string[]): Partial<T> {
	const result: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(obj)) {
		if (!keys.includes(key)) {
			result[key] = value;
		}
	}
	return result as Partial<T>;
}

// Same result as lodash `isObject`: true for objects, arrays and functions.
export function isObjectLike(value: unknown): value is object {
	return value !== null && (typeof value === "object" || typeof value === "function");
}

// Splits at the first ":" only. `app` and `token` never contain ":", but an `id` can.
export function splitAtFirstColon(value: string): [string, string] {
	const index = value.indexOf(":");
	if (index === -1) {
		return [value, ""];
	}
	return [value.slice(0, index), value.slice(index + 1)];
}

// Returns the current timestamp in seconds
export function now(): number {
	return Math.floor(Date.now() / 1000);
}
