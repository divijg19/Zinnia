import { appendFile } from "node:fs/promises";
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

async function refresh(cardUrl: string, secret?: string) {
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
		return {
			status: result.cacheStatus,
			problem: result.problems.join("; "),
		};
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
					status: "unknown",
					problem: "maintenance authentication not acknowledged",
				};
			}
			const result = await response.json();
			const status = result.cache?.status;
			if (
				response.ok &&
				result.ok === true &&
				(status === "hit" || status === "miss")
			) {
				return { status, problem: "" };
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
		if (attempt === 2) return { status: "failed", problem: failure };
		await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
	}
	throw new Error("unreachable refresh attempt");
}

type RedisReading = Awaited<
	ReturnType<NonNullable<ReturnType<typeof redisRenderReader>>>
>;

function describePublication(
	before: RedisReading | undefined,
	after: RedisReading,
	started: number,
	status: string,
) {
	const old = before?.entry;
	const entry = after.entry;
	const now = Date.now();
	const age = (timestamp: number | undefined, at: number) =>
		timestamp === undefined ? "—" : `${Math.round((at - timestamp) / 1000)} s`;
	const ages = `${age(old?.storedAtMs, started)} → ${age(entry?.storedAtMs, now)}`;
	const due =
		!old ||
		old.freshUntilMs <= started ||
		started - old.storedAtMs >= MIN_REFRESH_AGE_MS;
	const advanced =
		entry &&
		(old ? entry.storedAtMs > old.storedAtMs : entry.storedAtMs >= started);
	let label: string;
	if (!entry) label = after.error;
	else if (entry.storedAtMs > now || entry.freshUntilMs <= now)
		label = "stale or invalid timestamp";
	else if (before?.error === "Redis read failed")
		label = "baseline read failed";
	else if ((due || status === "miss") && !advanced)
		label = "fresh, publication not verified";
	else label = advanced ? "published" : "fresh";
	return {
		text: `${label} (${ages})`,
		ok: label === "published" || label === "fresh",
	};
}

export async function maintainEmbeds() {
	const manifest = await loadManifest("config/embeds.json");
	const override = process.env.BASE?.trim();
	const base = override || manifest.baseUrl;
	const shouldWarm = !override || process.env.WARM_OVERRIDE === "true";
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

	// Observe all reader-facing URLs before any maintenance request changes them.
	const serving = await Promise.all(
		manifest.embeds.map(async (embed) => {
			const card = joinUrl(base, embed.path);
			const result = await fetchCard(card, SMOKE_BUDGET_MS);
			reportFailedAttempts(result);
			return { embed, card, result };
		}),
	);
	const rows: string[] = [];
	let ok = true;
	for (const { embed, card, result } of serving) {
		const servingOk = result.problems.length === 0;
		const freshness = ["stale", "fallback"].includes(result.cacheStatus)
			? ", degraded freshness"
			: "";
		const reader = `${servingOk ? "passed" : `failed: ${result.problems.join("; ")}`} (${result.ms} ms, cache: ${result.cacheStatus}${freshness})`;
		let refreshText = "skipped (check-only)";
		let shared = override ? "skipped (custom origin)" : "not configured";
		let refreshOk = true;
		let redisOk = !redisConfigError;
		if (redisConfigError) shared = "incomplete CI configuration";
		if (shouldWarm) {
			const before = await readRedis?.(embed, base);
			const started = Date.now();
			console.log(
				`${embed.name}: ${secret ? "authenticated refresh" : "public refresh hint"}`,
			);
			const refreshed = await refresh(card, secret);
			const elapsed = Date.now() - started;
			refreshOk = !refreshed.problem;
			const label =
				refreshed.problem ||
				(refreshed.status === "hit" ? "already fresh" : "rendered");
			refreshText = `${refreshOk ? label : `failed: ${label}`} (${elapsed} ms, cache: ${refreshed.status})`;
			const after = await readRedis?.(embed, base);
			if (after) {
				const publication = describePublication(
					before,
					after,
					started,
					refreshed.status,
				);
				shared = publication.text;
				redisOk = publication.ok;
			}
		}
		const cells = [embed.name, reader, refreshText, shared].map((cell) =>
			cell.replaceAll("|", "\\|").replace(/[\r\n]+/g, " "),
		);
		rows.push(`| ${cells.join(" | ")} |`);
		ok = ok && servingOk && refreshOk && redisOk;
	}
	const summary = [
		"### Embed maintenance",
		"",
		"| Card | Reader serving (before refresh) | Refresh | Shared Redis snapshot (age before → after) |",
		"| --- | --- | --- | --- |",
		...rows,
		"",
	].join("\n");
	return { ok, summary };
}

if (import.meta.main) {
	const { ok, summary } = await maintainEmbeds();
	console.log(summary);
	if (process.env.GITHUB_STEP_SUMMARY) {
		await appendFile(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
	}
	if (!ok) process.exitCode = 1;
}
