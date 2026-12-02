/**
 * KV endpoint resolution, shared by every KV consumer in the repo.
 *
 * The candidate lists lived inline in `lib/patStore.ts`. The render cache
 * needs the same endpoint discovery, and duplicating a thirty-name env-var
 * ladder would let the two drift — a PAT store pointed at one bucket while
 * renders are cached in another. One resolution, one source of truth.
 *
 * `UPSTASH_PREFIX` is read per call rather than frozen at import so a
 * marketplace install that injects its env late still resolves (same
 * rationale as `stats/src/common/retryer.ts`).
 */
import { findEnv } from "./upstash.js";

const MARKETPLACE = {
	urls: ["KV_REST_API_URL"],
	tokens: ["KV_REST_API_TOKEN"],
};
const LEGACY = {
	urls: ["KV_REST_API_URL", "REST_URL", "URL", "KV_URL", "REDIS_URL"],
	tokens: ["KV_REST_API_TOKEN", "REST_TOKEN", "TOKEN"],
};

export type KvCredentials = { url: string; token: string };

function resolvePair(urls: string[], tokens: string[]): KvCredentials | null {
	const url = urls
		.map((name) => findEnv(name)?.trim())
		.find((value) => /^https?:\/\//i.test(value ?? ""));
	const token = tokens.map((name) => findEnv(name)?.trim()).find(Boolean);
	return url && token ? { url, token } : null;
}

function resolvePrefixed(prefix: string): KvCredentials | null {
	return resolvePair(
		LEGACY.urls.map((name) => `${prefix}_${name}`),
		LEGACY.tokens.map((name) => `${prefix}_${name}`),
	);
}

/** Resolved Upstash REST credentials, or `null` when KV is not configured. */
export function resolveKvCredentials(): KvCredentials | null {
	const prefix = process.env.UPSTASH_PREFIX?.trim().toUpperCase();
	return (
		(prefix ? resolvePrefixed(prefix) : null) ??
		resolvePair(MARKETPLACE.urls, MARKETPLACE.tokens) ??
		resolvePair(["UPSTASH_REDIS_REST_URL"], ["UPSTASH_REDIS_REST_TOKEN"]) ??
		resolvePrefixed("UPSTASH") ??
		resolvePrefixed("ZINNIA")
	);
}

export function hasManagedRedisEnv(): boolean {
	return Boolean(process.env.REDIS_URL);
}
