import { LRUCache } from "lru-cache";
import type { Session, SessionDataShape } from "./types";

type PendingRead = { count: number; stale: boolean };

// In-memory cache of sessions, with protection against old data from reads that overlap an invalidation.
export class SessionCache<T extends SessionDataShape> {
	private readonly lru: LRUCache<string, Session<T>>;
	// Cache time in ms
	private readonly cacheTimeMs: number;
	// Redis reads that can write to the cache, per cache key. `stale` is set when an invalidation comes during the read.
	private readonly pendingReads = new Map<string, PendingRead>();

	constructor(cachetime: number, cachemax: number | undefined) {
		this.cacheTimeMs = cachetime * 1000;
		this.lru = new LRUCache<string, Session<T>>({
			max: cachemax ? (cachemax > 0 ? cachemax : 5000) : 5000,
			ttl: this.cacheTimeMs,
			updateAgeOnGet: false,
			ttlAutopurge: false,
		});
	}

	// Returns a copy of the cached session: a change by the caller must not change the cache.
	public get(key: string): Session<T> | undefined {
		const cached = this.lru.get(key);
		return cached ? structuredClone(cached) : undefined;
	}

	// Stores a copy of the session. A cache hit does not extend the session in Redis. So the entry is kept for
	// max. half of the remaining session time: an active session is then extended in Redis before it expires.
	// Data of a read that was marked as stale is not stored.
	public set(key: string, session: Session<T>, read: PendingRead | null): void {
		if (read?.stale) {
			return;
		}
		const ttl = Math.min(this.cacheTimeMs, session.ttl * 500);
		if (ttl >= 1) {
			this.lru.set(key, structuredClone(session), { ttl });
		}
	}

	// Called for each invalidation message: a read of this session that is still running must not write its old data.
	public invalidate(key: string): void {
		const pending = this.pendingReads.get(key);
		if (pending) {
			pending.stale = true;
		}
		this.lru.delete(key);
	}

	// Registers a Redis read for a cache key
	public beginRead(key: string): PendingRead {
		let pending = this.pendingReads.get(key);
		if (!pending) {
			pending = { count: 0, stale: false };
			this.pendingReads.set(key, pending);
		}
		pending.count++;
		return pending;
	}

	// Unregisters a Redis read. The caller keeps its reference to read `stale`.
	public endRead(key: string, pending: PendingRead): void {
		pending.count--;
		if (pending.count === 0 && this.pendingReads.get(key) === pending) {
			this.pendingReads.delete(key);
		}
	}

	public clear(): void {
		this.lru.clear();
	}

	// For tests and diagnostics
	public has(key: string): boolean {
		return this.lru.has(key);
	}

	// For tests and diagnostics
	public get size(): number {
		return this.lru.size;
	}

	// For tests and diagnostics: remaining cache time of an entry in ms
	public getRemainingTTL(key: string): number {
		return this.lru.getRemainingTTL(key);
	}
}
