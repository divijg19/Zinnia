import { resolveKvCredentials } from "../../lib/kv/credentials.js";
import { upstashCallWithin } from "../../lib/kv/upstash.js";

const SNAPSHOT_KV_TIMEOUT_MS = 400;
const MAX_LOCAL_SNAPSHOTS = 64;
const local = new Map<string, { value: string; expiresAt: number }>();

function readLocal(key: string): string | null {
	const entry = local.get(key);
	if (!entry) return null;
	local.delete(key);
	if (Date.now() >= entry.expiresAt) return null;
	local.set(key, entry);
	return entry.value;
}

function writeLocal(key: string, value: string, ttlSeconds: number): void {
	local.delete(key);
	if (local.size >= MAX_LOCAL_SNAPSHOTS) {
		const oldest = local.keys().next().value;
		if (oldest !== undefined) local.delete(oldest);
	}
	local.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
}

const cache = {
	async get(key: string): Promise<string | null> {
		const cached = readLocal(key);
		if (cached !== null) return cached;
		const creds = resolveKvCredentials();
		if (!creds) return null;
		try {
			const raw = await upstashCallWithin(
				creds.url,
				creds.token,
				SNAPSHOT_KV_TIMEOUT_MS,
				"GET",
				key,
			);
			// A local write may have completed while the remote read was pending.
			return readLocal(key) ?? (typeof raw === "string" ? raw : null);
		} catch {
			if (process.env.UPSTASH_DEBUG === "1")
				console.warn("streak: snapshot Redis read failed");
			return readLocal(key);
		}
	},
	async set(key: string, value: string, ttlSeconds = 300): Promise<void> {
		const ttl = Math.max(1, Math.floor(ttlSeconds));
		writeLocal(key, value, ttl);
		const creds = resolveKvCredentials();
		if (!creds) return;
		try {
			await upstashCallWithin(
				creds.url,
				creds.token,
				SNAPSHOT_KV_TIMEOUT_MS,
				"SET",
				key,
				value,
				"EX",
				String(ttl),
			);
		} catch {
			if (process.env.UPSTASH_DEBUG === "1")
				console.warn("streak: snapshot Redis write failed");
		}
	},
};

// Keep the asynchronous export for existing consumers of the Streak bundle.
export async function getCache() {
	return cache;
}
