import crypto from "node:crypto";
import { cardIdentityParams } from "./card-identity.js";
import { emptyRenderer } from "./errors.js";
import { resolveTimeoutMs } from "./fetch-timeout.js";
import { resolveKvCredentials } from "./kv/credentials.js";
import { kvNamespace } from "./kv/namespace.js";
import { upstashCallWithin } from "./kv/upstash.js";

/**
 * Cross-instance cache for rendered SVG bodies, plus the stale-if-error policy
 * that keeps a README embed from ever rendering blank.
 *
 * Why this exists: the only cache in front of GitHub's API was the CDN. Every
 * revalidation of a 24h TTL re-ran the full fetch (measured 1.0-6.3s cold),
 * the five cards on one README page share a TTL and therefore expire together,
 * and GitHub Camo gives up after 10s of fetching. A miss inside that window
 * renders as a broken image that only a refresh appears to fix, because Camo
 * caches nothing on failure. Serving the previous render keeps the card
 * visible and bounds the origin's worst case well inside Camo's budget.
 *
 * Tiers, in read order:
 * 1. process memory - free, and serves warm instances
 * 2. Upstash KV     - shares renders across instances and deployments
 *
 * Both are best-effort. A KV outage degrades to the previous behavior (fetch
 * upstream) instead of failing the request.
 */

/**
 * KV budget. Deliberately far below the 5s used for PAT coordination: this call
 * sits in front of the render, so a slow KV must never be the reason an embed
 * exceeds Camo's fetch timeout.
 */
const RENDER_KV_TIMEOUT_MS = 400;

/**
 * How long a render stays usable once its freshness window closes. A day is
 * long enough to ride out an upstream or token outage, short enough that a
 * recovery replaces the card on the next request rather than days later.
 */
const STALE_WINDOW_SECONDS = 86400;

/**
 * TTL advertised when serving a stale render. Short on purpose: the body is
 * past its freshness window, so downstream caches (Camo included) should come
 * back quickly instead of pinning an out-of-date card for another day.
 */
export const STALE_SERVE_SECONDS = 60;

// Only an established card can be refreshed on demand, and only after five
// hours since its last successful render. This keeps a public refresh hint
// from repeatedly fetching upstream for a newly rendered card.
export const MIN_REFRESH_AGE_MS = 5 * 60 * 60 * 1000;

export function shouldRefreshRender(
	url: URL,
	cached: CachedRender | null,
): boolean {
	return (
		url.searchParams.get("_refresh") === "1" &&
		cached !== null &&
		Date.now() - cached.storedAtMs >= MIN_REFRESH_AGE_MS
	);
}

/**
 * Cap on entries held per service in process memory. Serverless instances are
 * short-lived so a small bound is plenty; it exists only to stop a pathological
 * parameter space (one entry per distinct query string) growing without limit.
 */
const MEMORY_ENTRIES_PER_SERVICE = 64;

/** Which tier produced a response body. `transient`/`fallback` are set by the error paths. */
export type CacheStatus = "hit" | "miss" | "stale";

export type CachedRender = {
	svg: string;
	/** Epoch ms after which the body should be refreshed but is still usable. */
	freshUntilMs: number;
	storedAtMs: number;
};

type RenderFreshness =
	| { status: "hit"; freshUntilMs: number }
	| { status: "miss" | "stale" };

export type RenderOutcome = {
	svg: string;
	/**
	 * Diagnostic headers the producer set while rendering (e.g. which streak
	 * renderer won). Empty on cache paths, where no producer ran and claiming
	 * one would be a lie.
	 */
	headers: Record<string, string>;
	/** Age of the served body in ms when it came from the cache. */
	ageMs: number;
	/** True when the producer overran its deadline and the stale body was used. */
	deadlineExceeded: boolean;
} & RenderFreshness;

/**
 * What a producer may return: a bare SVG string, or one plus diagnostic
 * headers to re-apply when the body is actually served.
 */
export type RenderedSvg =
	| string
	| { svg: string; headers?: Record<string, string> };

/** Raised when a producer outlives its deadline. */
export class RenderDeadlineError extends Error {
	constructor(readonly budgetMs: number) {
		super(`render deadline exceeded after ${budgetMs}ms`);
		this.name = "RenderDeadlineError";
	}
}

export function renderSnapshotKey(service: string, cacheKey: string): string {
	const digest = crypto
		.createHash("sha1")
		.update(cacheKey, "utf8")
		.digest("hex")
		.slice(0, 24);
	// Earlier stats and language entries could contain data from a caller's PAT.
	const scope = service === "stats" || service === "top-langs" ? "public:" : "";
	return `${kvNamespace()}:rc:${service.toLowerCase()}:${scope}${digest}`;
}

/**
 * Canonical cache identity for a card request.
 *
 * `debug` and `cache` are control parameters, not card content: `?cache=`
 * selects a TTL instead of describing a different card, and `?debug=1` asks
 * for JSON instead of an image. Excluding them means one URL family shares one
 * render and `?cache=` stops being a silent cache buster. Underscore params are
 * dropped so ad-hoc probes (the embed smoke script's `&_cb=`) exercise the real
 * cache rather than evicting it. `user` and `username` are the same account,
 * so they collapse to one key too (see `lib/card-identity.ts`): otherwise a
 * rename in a profile README silently unwarms the card it still embeds.
 */
export function renderCacheKey(url: URL): string {
	const params = new URLSearchParams();
	for (const [key, value] of cardIdentityParams(
		url.pathname,
		url.searchParams,
	)) {
		const lower = key.toLowerCase();
		if (lower === "debug" || lower === "cache") continue;
		if (key.startsWith("_")) continue;
		params.append(key, value);
	}
	const query = params.toString();
	return query ? `${url.pathname}?${query}` : url.pathname;
}

/** `RENDER_CACHE=0` turns the cache off entirely (tests, and field debugging). */
function enabled(): boolean {
	const raw = (process.env.RENDER_CACHE ?? "").trim().toLowerCase();
	return !(raw === "0" || raw === "false" || raw === "no" || raw === "off");
}

const memory = new Map<string, CachedRender>();
const memoryKey = (service: string, cacheKey: string) =>
	`${service}:${cacheKey}`;

function readMemory(service: string, cacheKey: string): CachedRender | null {
	const hit = memory.get(memoryKey(service, cacheKey));
	if (!hit) return null;
	if (Date.now() > expiresAtFor(hit)) {
		memory.delete(memoryKey(service, cacheKey));
		return null;
	}
	return hit;
}

function writeMemory(
	service: string,
	cacheKey: string,
	entry: CachedRender,
): void {
	const key = memoryKey(service, cacheKey);
	const prefix = `${service}:`;
	if (!memory.has(key)) {
		let own = 0;
		for (const k of memory.keys()) if (k.startsWith(prefix)) own++;
		// Map preserves insertion order, so the first owned key is the oldest.
		for (const k of memory.keys()) {
			if (own < MEMORY_ENTRIES_PER_SERVICE) break;
			if (k.startsWith(prefix)) {
				memory.delete(k);
				own--;
			}
		}
	}
	memory.set(key, entry);
}

/** Drop every process-local entry. Exported for tests. */
export function clearRenderMemory(): void {
	memory.clear();
}

type KvPayload = { v: 1; ts: number; fresh: number; svg: string };

export function decodeRenderSnapshot(raw: unknown): CachedRender | null {
	if (typeof raw !== "string" || !raw) return null;
	let payload: KvPayload;
	try {
		payload = JSON.parse(raw) as KvPayload;
	} catch {
		return null;
	}
	if (
		payload?.v !== 1 ||
		typeof payload.svg !== "string" ||
		!payload.svg ||
		!Number.isFinite(payload.ts) ||
		!Number.isSafeInteger(payload.fresh) ||
		payload.fresh < 0
	) {
		return null;
	}
	return {
		svg: payload.svg,
		storedAtMs: payload.ts,
		freshUntilMs: payload.ts + payload.fresh * 1000,
	};
}

async function readKv(
	service: string,
	cacheKey: string,
): Promise<CachedRender | null> {
	const creds = resolveKvCredentials();
	if (!creds) return null;
	try {
		const raw = await upstashCallWithin(
			creds.url,
			creds.token,
			RENDER_KV_TIMEOUT_MS,
			"GET",
			renderSnapshotKey(service, cacheKey),
		);
		return decodeRenderSnapshot(raw);
	} catch {
		return null;
	}
}

async function writeKv(
	service: string,
	cacheKey: string,
	entry: CachedRender,
	freshSeconds: number,
): Promise<void> {
	const creds = resolveKvCredentials();
	if (!creds) return;
	const payload: KvPayload = {
		v: 1,
		ts: entry.storedAtMs,
		fresh: freshSeconds,
		svg: entry.svg,
	};
	const ttl = freshSeconds + STALE_WINDOW_SECONDS;
	try {
		await upstashCallWithin(
			creds.url,
			creds.token,
			RENDER_KV_TIMEOUT_MS,
			"SET",
			renderSnapshotKey(service, cacheKey),
			JSON.stringify(payload),
			"EX",
			String(ttl),
		);
	} catch {
		// best-effort: a failed write only costs a refetch next time
	}
}

function expiresAtFor(entry: CachedRender): number {
	return entry.freshUntilMs + STALE_WINDOW_SECONDS * 1000;
}

/**
 * Read a render from every tier. Returns the cached body whether fresh or past
 * its freshness window, up to the end of the stale window.
 */
export async function getCachedRender(
	service: string,
	cacheKey: string,
): Promise<CachedRender | null> {
	if (!enabled()) return null;
	const fromMemory = readMemory(service, cacheKey);
	if (fromMemory) return fromMemory;
	const fromKv = await readKv(service, cacheKey);
	// A render or another promotion can complete while the remote read is pending.
	const current = readMemory(service, cacheKey);
	if (!fromKv || Date.now() > expiresAtFor(fromKv)) return current;
	if (current && current.storedAtMs >= fromKv.storedAtMs) return current;
	writeMemory(service, cacheKey, fromKv);
	return fromKv;
}

export async function setCachedRender(
	service: string,
	cacheKey: string,
	svg: string,
	freshSeconds: number,
): Promise<void> {
	if (!enabled() || !svg) return;
	const now = Date.now();
	const freshness = Math.max(0, Math.floor(freshSeconds));
	const entry: CachedRender = {
		svg,
		storedAtMs: now,
		freshUntilMs: now + freshness * 1000,
	};
	writeMemory(service, cacheKey, entry);
	await writeKv(service, cacheKey, entry, freshness);
}

/** An in-flight render attempt. Compared by identity, never by promise value. */
type InFlightSlot = {
	promise: Promise<RenderedSvg>;
	fullRefresh: boolean;
	waitingFor?: InFlightSlot;
	/** Set when this attempt can still write, but new requests may replace it. */
	lateWriteTimer?: ReturnType<typeof setTimeout>;
	persisting?: boolean;
	maintenanceWaiters?: number;
};

const inFlight = new Map<string, InFlightSlot>();

/** Renders currently coalescing. Exported for tests. */
export function inFlightCount(): number {
	let count = 0;
	for (const slot of inFlight.values()) {
		if (slot.lateWriteTimer === undefined) count++;
	}
	return count;
}

/**
 * Wall-clock budget for a render when a cached body is available. At this point
 * the deadline is not a hard limit but a latency choice: hitting it means a
 * stale card can be served immediately, so there is nothing to gain by waiting.
 */
export const RENDER_DEADLINE_MS = 3500;

/**
 * Budget when there is nothing cached, so the real card is the only good answer
 * and an error card would be strictly worse.
 *
 * The number is the whole point of the embed contract, so here is the
 * arithmetic, measured against the live deployment:
 *
 * - GitHub Camo fetches an origin image with a ten second socket timeout
 *   (`CAMO_SOCKET_TIMEOUT`) and does not cache a failure, so a response that
 *   arrives after that is a broken image, not a slow card.
 * - The platform's own overhead - cold start, routing - is invisible to us and
 *   measured 0.4-1.4s on the no-work health route.
 * - A cold render of the stats card measured 5.5-6.6s end to end; a cache hit
 *   answers in 0.44-0.54s.
 *
 * 7000ms of budget plus the platform's 1.4s worst case leaves the response at
 * 8.4s, which is inside Camo's window with room for its own fetch and
 * processing. The previous 8500ms could reach 9.9s - past the limit, where
 * the answer is a 404 and a broken image rather than a card.
 *
 * It also sits above the outbound fetch budget (`DEFAULT_FETCH_TIMEOUT_MS`,
 * 6000ms), so a hung upstream gives up inside the ceiling and produces the
 * error card at a known time, rather than the deadline firing on a producer
 * that was still waiting on a socket.
 */
export const RENDER_CEILING_MS = 7000;

/**
 * Budget for one render. See the two constants for why they differ.
 *
 * Both are overridable per deployment (`RENDER_DEADLINE_MS`,
 * `RENDER_CEILING_MS`); `deadlineMs` on the call overrides both, which is how
 * tests drive the timeout deterministically.
 */
export function renderBudgetMs(hasCachedBody: boolean): number {
	return resolveTimeoutMs(
		hasCachedBody
			? process.env.RENDER_DEADLINE_MS
			: process.env.RENDER_CEILING_MS,
		hasCachedBody ? RENDER_DEADLINE_MS : RENDER_CEILING_MS,
	);
}

/**
 * The render budget minus the time the request has already spent.
 *
 * The budget is a contract with the embedder: the *response* has to arrive
 * inside Camo's window, not just the render. A handler that has already spent
 * time - the render cache lookup is a KV read with its own budget - must
 * render into what is left, or the total overruns.
 *
 * @param startedAt when the handler began, in epoch milliseconds
 * @param hasCachedBody whether a previous render is available to fall back on
 */
export function remainingRenderBudget(
	startedAt: number,
	hasCachedBody: boolean,
): number {
	const spent = Date.now() - startedAt;
	return Math.max(0, renderBudgetMs(hasCachedBody) - spent);
}

/**
 * Share an active render. A retry supersedes a producer that stopped coalescing.
 * Coalescing is per card key and per instance.
 */
function produceCoalesced(
	coalesceKey: string,
	produce: () => Promise<RenderedSvg>,
	persist: (result: RenderedSvg) => Promise<void>,
	fullRefresh: boolean,
): InFlightSlot {
	const existing = inFlight.get(coalesceKey);
	let prior: InFlightSlot | undefined;
	if (existing) {
		if (existing.lateWriteTimer === undefined) {
			if (!fullRefresh || existing.fullRefresh) return existing;
			// A forced fetch must run even if an ordinary render is in flight.
			// Let that render finish before the full refresh touches shared data.
			prior = existing;
		}
		releaseInFlight(coalesceKey, existing);
	}
	// Start in a microtask so the slot is registered before the producer runs.
	const start = () => {
		if (prior && inFlight.get(coalesceKey) !== slot) {
			throw new Error("queued full refresh was replaced");
		}
		slot.waitingFor = undefined;
		return produce();
	};
	const slot: InFlightSlot = {
		fullRefresh,
		waitingFor: prior,
		promise: Promise.resolve(prior?.promise)
			.then(start, start)
			.then(async (result) => {
				const current = inFlight.get(coalesceKey);
				if (current !== slot && current?.waitingFor !== slot) return result;
				clearTimeout(slot.lateWriteTimer);
				slot.lateWriteTimer = undefined;
				// Keep sharing this attempt until the bounded KV write finishes.
				// Starting a retry now could overlap writes for the same key.
				slot.persisting = true;
				await persist(result);
				return result;
			})
			.finally(() => releaseInFlight(coalesceKey, slot)),
	};
	inFlight.set(coalesceKey, slot);
	return slot;
}

/** Clear a slot, but only if it is still the current attempt for that card. */
function releaseInFlight(coalesceKey: string, slot: InFlightSlot): void {
	clearTimeout(slot.lateWriteTimer);
	if (inFlight.get(coalesceKey) === slot) inFlight.delete(coalesceKey);
}

function allowRenderRetry(coalesceKey: string, slot: InFlightSlot): void {
	if (
		inFlight.get(coalesceKey) !== slot ||
		slot.persisting ||
		slot.lateWriteTimer !== undefined
	)
		return;
	// A late render may still warm the cache if no retry replaced it. Forget
	// it after a bounded grace period so a hung producer cannot occupy the map.
	slot.lateWriteTimer = setTimeout(
		() => releaseInFlight(coalesceKey, slot),
		renderBudgetMs(false),
	);
	slot.lateWriteTimer.unref?.();
}

/**
 * A deadline that rejects with `RenderDeadlineError` (immediately if exhausted).
 * Always disposed by the
 * caller so a cache deadline can never hold the event loop open.
 *
 * Also used by other work that needs a bounded response time.
 */
export function withDeadline<T>(promise: Promise<T>, budgetMs: number) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const guard =
		budgetMs > 0
			? new Promise<never>((_resolve, reject) => {
					timer = setTimeout(
						() => reject(new RenderDeadlineError(budgetMs)),
						budgetMs,
					);
					// A pending cache deadline must never keep the instance alive.
					timer.unref?.();
				})
			: Promise.reject(new RenderDeadlineError(budgetMs));
	const settled = guard ? Promise.race([promise, guard]) : promise;
	const dispose = () => {
		if (timer !== undefined) clearTimeout(timer);
	};
	return { settled, dispose };
}

/**
 * Serve a card from cache when possible, otherwise render it, and fall back to
 * the last known good render instead of an error card.
 *
 * 1. cached and still fresh  -> `hit`, no upstream call at all
 * 2. producer succeeds       -> `miss`, cached for next time
 * 3. producer fails/overruns -> `stale`, the previous render
 * 4. nothing cached          -> rethrow, so the route's error card applies
 *
 * `freshSeconds` is the deployment's freshness window for the stored render.
 */
export async function renderWithFallback(options: {
	service: string;
	cacheKey: string;
	freshSeconds: number;
	/**
	 * The entry already read for this card. Required rather than looked up
	 * internally: every route needs it anyway - card-handler to survive a
	 * missing PAT, streak to answer before running its flow - and making the
	 * caller pass it keeps the cache read visible at each call site instead of
	 * hidden behind an optional parameter with three possible meanings.
	 */
	cached: CachedRender | null;
	produce: () => Promise<RenderedSvg>;
	deadlineMs?: number;
	/** Bypass a fresh hit without changing the cache identity or fallback. */
	refresh?: boolean;
	/** Public deadlines must not retire a render a trusted refresh is still awaiting. */
	maintenance?: boolean;
	/** Bypass a fresh hit and require a full refresh rather than joining an ordinary render. */
	fullRefresh?: boolean;
	/** Publish an optional secondary snapshot only if this producer still owns the slot. */
	storeFallback?: (svg: string) => Promise<void>;
	/** Run independently without reading, sharing or storing cached data. */
	bypassCache?: boolean;
}): Promise<RenderOutcome> {
	const { service, cacheKey, freshSeconds, produce, bypassCache } = options;
	const coalesceKey = `${service}:${cacheKey}`;
	const cached = bypassCache ? null : options.cached;
	const budgetMs = options.deadlineMs ?? renderBudgetMs(Boolean(cached));

	if (
		cached &&
		!options.refresh &&
		!options.fullRefresh &&
		Date.now() < cached.freshUntilMs
	) {
		return {
			svg: cached.svg,
			status: "hit",
			freshUntilMs: cached.freshUntilMs,
			headers: {},
			ageMs: Date.now() - cached.storedAtMs,
			deadlineExceeded: false,
		};
	}

	const slot = bypassCache
		? null
		: produceCoalesced(
				coalesceKey,
				produce,
				async (result) => {
					const svg = typeof result === "string" ? result : result.svg;
					if (!svg) return;
					await Promise.all([
						setCachedRender(service, cacheKey, svg, freshSeconds),
						options.storeFallback?.(svg),
					]);
				},
				options.fullRefresh ?? false,
			);
	const { settled, dispose } = withDeadline(
		slot ? slot.promise : produce(),
		budgetMs,
	);
	if (slot && options.maintenance) {
		slot.maintenanceWaiters = (slot.maintenanceWaiters ?? 0) + 1;
	}

	try {
		const produced = await settled;
		const svg = typeof produced === "string" ? produced : produced.svg;
		if (!svg) emptyRenderer(service);
		return {
			svg,
			status: "miss",
			headers: typeof produced === "string" ? {} : (produced.headers ?? {}),
			ageMs: 0,
			deadlineExceeded: false,
		};
	} catch (err) {
		// A late producer can persist only while its slot is still current.
		// `settled` is a race participant, so its later settlement - including
		// rejection - is already handled and cannot surface as an unhandled
		// rejection here.
		if (
			slot &&
			err instanceof RenderDeadlineError &&
			(slot.maintenanceWaiters ?? 0) <= (options.maintenance ? 1 : 0)
		) {
			allowRenderRetry(coalesceKey, slot);
		}
		// An ordinary render can finish and publish while a full refresh waits
		// behind it. That snapshot is usable even if this request began cold.
		const current = slot?.fullRefresh ? readMemory(service, cacheKey) : null;
		const fallback =
			current && (!cached || current.storedAtMs >= cached.storedAtMs)
				? current
				: cached;
		if (fallback) {
			return {
				svg: fallback.svg,
				status: "stale",
				headers: {},
				ageMs: Date.now() - fallback.storedAtMs,
				deadlineExceeded: err instanceof RenderDeadlineError,
			};
		}
		throw err;
	} finally {
		if (slot && options.maintenance && slot.maintenanceWaiters) {
			slot.maintenanceWaiters--;
		}
		dispose();
	}
}

/**
 * Limit downstream freshness to the time left on a cached render. Round down
 * because Cache-Control uses whole seconds.
 */
export function ttlForCacheHit(
	cached: Pick<CachedRender, "freshUntilMs">,
	responseSeconds: number,
): number {
	const remaining = Math.floor((cached.freshUntilMs - Date.now()) / 1000);
	return Math.min(responseSeconds, Math.max(0, remaining));
}

export function ttlForOutcome(
	outcome: RenderFreshness,
	responseSeconds: number,
): number {
	if (outcome.status === "stale") return STALE_SERVE_SECONDS;
	if (outcome.status === "hit") {
		return ttlForCacheHit(outcome, responseSeconds);
	}
	return responseSeconds;
}

/** Record which tier produced the body. */
export function markCacheStatus(
	res: { setHeader: (k: string, v: string) => unknown },
	status: CacheStatus,
): void {
	res.setHeader("X-Cache-Status", status);
}
