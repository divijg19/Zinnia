import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

// Generic cache module used by multiple SVG proxy handlers. Each service may
// override its cache directory by setting `${SERVICE}_CACHE_DIR` env var (e.g.
// TROPHY_CACHE_DIR or STREAK_CACHE_DIR). A global `CACHE_DIR` env var can also
// be used as a fallback base.

function computeKeyFromUrl(url: string): string {
	const h = crypto.createHash("sha1").update(url, "utf8").digest("hex");
	return h.slice(0, 16);
}

function serviceCacheDir(service: string): string | null {
	const svcEnv = `${service.toUpperCase()}_CACHE_DIR`;
	if (process.env[svcEnv]) return path.resolve(process.env[svcEnv] as string);
	if (process.env.CACHE_DIR)
		return path.resolve(process.env.CACHE_DIR as string, service);

	// Do NOT default to a repo-local `./cache` directory. Returning `null`
	// means filesystem cache is disabled unless explicitly enabled via
	// `<SERVICE>_CACHE_DIR` or `CACHE_DIR` environment variables.
	return null;
}

type CacheRecord = {
	v: 1;
	body: string;
	etag: string;
	ts: number;
	ttl?: number;
};

function recordPath(dir: string, key: string): string {
	return path.join(dir, `${computeKeyFromUrl(key)}.v1.json`);
}

export async function writeCacheWithMeta(
	service: string,
	url: string,
	body: string,
	etag: string,
	ttlSeconds?: number,
): Promise<void> {
	let temporary: string | undefined;
	try {
		const dir = serviceCacheDir(service);
		if (!dir) return; // filesystem cache disabled

		if (
			process.env[`${service.toUpperCase()}_CACHE_DIR`] ||
			(!process.env.VITEST_WORKER_ID && process.env.NODE_ENV !== "test")
		) {
			await fs.mkdir(dir, { recursive: true });
		}
		const file = recordPath(dir, url);
		temporary = `${file}.${crypto.randomUUID()}.tmp`;
		const record: CacheRecord = {
			v: 1,
			body,
			etag,
			ts: Date.now(),
			ttl: ttlSeconds,
		};
		await fs.writeFile(temporary, JSON.stringify(record), { flag: "wx" });
		await fs.rename(temporary, file);
		temporary = undefined;
	} catch {
		// best-effort
	} finally {
		if (temporary) await fs.unlink(temporary).catch(() => {});
	}
}

export async function readCacheWithMeta(
	service: string,
	url: string,
): Promise<Omit<CacheRecord, "v"> | null> {
	try {
		const dir = serviceCacheDir(service);
		if (!dir) return null; // filesystem cache disabled

		const record = JSON.parse(
			await fs.readFile(recordPath(dir, url), "utf8"),
		) as CacheRecord;
		if (
			record?.v !== 1 ||
			typeof record.body !== "string" ||
			typeof record.etag !== "string" ||
			!Number.isFinite(record.ts) ||
			(record.ttl !== undefined &&
				(!Number.isFinite(record.ttl) || record.ttl < 0))
		) {
			return null;
		}
		const { body, etag, ts, ttl } = record;
		return { body, etag, ts, ttl };
	} catch {
		return null;
	}
}

export function computeEtag(body: string): string {
	const hash = crypto.createHash("sha1").update(body, "utf8").digest("hex");
	return hash.slice(0, 16);
}
