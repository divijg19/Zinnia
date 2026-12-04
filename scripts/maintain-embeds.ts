import { MIN_REFRESH_AGE_MS } from "../lib/render-cache.ts";
import {
	cacheBustParam,
	fetchCard,
	joinUrl,
	loadManifest,
	reportFailedAttempts,
	SMOKE_BUDGET_MS,
	WARM_BUDGET_MS,
} from "./lib/embed-contract.ts";
import { redisRenderReader } from "./lib/redis-renders.ts";

const RETRY_DELAY_MS = 10_000;
const manifest = await loadManifest("config/embeds.json");
const override = process.env.BASE;
const base = override || manifest.baseUrl;
const secret = override ? undefined : process.env.EMBEDS_REFRESH_TOKEN;
let readRedis: ReturnType<typeof redisRenderReader> = null;
let redisConfigError = false;
if (!override) {
	try {
		readRedis = redisRenderReader();
	} catch {
		console.error("Redis verification requires both read-only CI secrets");
		redisConfigError = true;
	}
}
if (secret && new URL(base).protocol !== "https:") {
	throw new Error(
		"Authenticated embed maintenance requires an HTTPS manifest origin",
	);
}

async function refresh(cardUrl: string) {
	const url = new URL(cardUrl);
	url.searchParams.set("_refresh", "1");
	if (!secret) {
		url.searchParams.set("_cb", cacheBustParam().slice("_cb=".length));
		const result = await fetchCard(
			url.href,
			WARM_BUDGET_MS,
			1,
			RETRY_DELAY_MS,
			true,
		);
		reportFailedAttempts(result);
		return { status: result.cacheStatus, ok: result.problems.length === 0 };
	}
	url.searchParams.set("debug", "1");
	for (let attempt = 1; attempt <= 2; attempt++) {
		url.searchParams.set("_cb", cacheBustParam().slice("_cb=".length));
		let failure: string;
		try {
			const response = await fetch(url, {
				headers: { "X-Zinnia-Refresh-Token": secret },
				cache: "no-store",
				redirect: "error",
				signal: AbortSignal.timeout(WARM_BUDGET_MS),
			});
			if (response.headers.get("x-zinnia-refresh") !== "authenticated") {
				return {
					status: "maintenance authentication not acknowledged",
					ok: false,
				};
			}
			const result = await response.json();
			const status = result.cache?.status;
			if (
				response.ok &&
				result.ok === true &&
				(status === "hit" || status === "miss")
			) {
				return { status, ok: true };
			}
			failure =
				result.cache?.deadlineExceeded ||
				String(result.error).includes("RenderDeadlineError")
					? "render deadline exceeded"
					: result.stage === "validation"
						? "validation failed"
						: "render failed";
		} catch {
			failure = "maintenance request failed or timed out";
		}
		console.log(`  refresh attempt ${attempt}/2: ${failure}`);
		if (attempt === 2) return { status: failure, ok: false };
		await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
	}
	throw new Error("unreachable refresh attempt");
}

// Observe all reader-facing URLs before any maintenance request changes them.
const serving = await Promise.all(
	manifest.embeds.map(async (embed) => {
		const result = await fetchCard(joinUrl(base, embed.path), SMOKE_BUDGET_MS);
		console.log(
			`${embed.name}: serving ${result.status || "failed"} (${result.ms}ms, ${result.cacheStatus})`,
		);
		reportFailedAttempts(result);
		return result;
	}),
);

console.log(
	secret ? "Using authenticated refresh" : "Using public refresh hint",
);
const rows: string[] = [];
for (const [index, embed] of manifest.embeds.entries()) {
	const served = serving[index];
	if (!served) throw new Error(`Missing serving result for ${embed.name}`);
	const before = await readRedis?.(embed, base);
	const started = Date.now();
	const old = before?.entry;
	const due =
		!old ||
		old.freshUntilMs <= started ||
		started - old.storedAtMs >= MIN_REFRESH_AGE_MS;
	console.log(`${embed.name}: checking refresh`);
	const refreshed = await refresh(joinUrl(base, embed.path));
	const after = await readRedis?.(embed, base);
	let shared = redisConfigError
		? "incomplete CI configuration"
		: "not configured";
	let redisOk = !redisConfigError;
	if (after) {
		const now = Date.now();
		const entry = after.entry;
		const advanced =
			entry &&
			(old ? entry.storedAtMs > old.storedAtMs : entry.storedAtMs >= started);
		if (!entry) shared = after.error;
		else if (entry.storedAtMs > now || entry.freshUntilMs <= now)
			shared = "stale or invalid timestamp";
		else if (before?.error === "Redis read failed")
			shared = "baseline read failed";
		else if ((due || refreshed.status === "miss") && !advanced)
			shared = "fresh, publication not verified";
		else {
			shared = advanced ? "published" : "fresh";
		}
		redisOk = shared === "published" || shared === "fresh";
	}
	const servingOk = served.problems.length === 0;
	const freshness = ["stale", "fallback"].includes(served.cacheStatus)
		? ", degraded freshness"
		: "";
	const reader = `${servingOk ? "passed" : "failed"} (${served.ms} ms${freshness})`;
	const refreshLabel =
		refreshed.status === "hit"
			? "already fresh"
			: refreshed.status === "miss"
				? "rendered"
				: refreshed.status;
	rows.push(
		`| ${embed.name} | ${reader} | ${refreshed.ok ? refreshLabel : `failed: ${refreshLabel}`} | ${shared} |`,
	);
	if (!servingOk || !refreshed.ok || !redisOk) process.exitCode = 1;
}
const summary = [
	"### Embed maintenance",
	"",
	"| Card | Reader serving (before refresh) | Refresh | Shared Redis snapshot |",
	"| --- | --- | --- | --- |",
	...rows,
	"",
].join("\n");
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) {
	const { appendFile } = await import("node:fs/promises");
	await appendFile(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
}
