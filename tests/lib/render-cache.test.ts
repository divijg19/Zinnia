import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The suite-wide setup disables the render cache so route tests always exercise
// the real fetch. These tests drive it explicitly.
process.env.RENDER_CACHE = "1";

import {
	clearRenderMemory,
	getCachedRender,
	inFlightCount,
	markCacheStatus,
	RENDER_CEILING_MS,
	RENDER_DEADLINE_MS,
	remainingRenderBudget,
	renderBudgetMs,
	renderCacheKey,
	renderWithFallback,
	STALE_SERVE_SECONDS,
	setCachedRender,
	shouldRefreshRender,
	ttlForOutcome,
	withDeadline,
} from "../../lib/render-cache.js";

const KV_URL = "https://upstash.test";

/**
 * Minimal Upstash REST stand-in. `upstashCallWithin` posts `[cmd, ...args]` and
 * reads `result`, so GET/SET with EX is all the render cache uses.
 */
function fakeKv() {
	const store = new Map<string, string>();
	const calls: string[][] = [];
	const impl = async (_url: string, init: RequestInit) => {
		const cmd = JSON.parse(String(init.body)) as string[];
		calls.push(cmd);
		if (cmd[0] === "GET") {
			const value = store.get(cmd[1] as string);
			return new Response(JSON.stringify({ result: value ?? null }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}
		if (cmd[0] === "SET") {
			store.set(cmd[1] as string, String(cmd[2]));
			return new Response(JSON.stringify({ result: "OK" }), { status: 200 });
		}
		return new Response(JSON.stringify({ result: null }), { status: 200 });
	};
	return { store, calls, impl };
}

function clearKvEnv() {
	delete process.env.UPSTASH_REST_URL;
	delete process.env.UPSTASH_REST_TOKEN;
	delete process.env.ZINNIA_REST_URL;
	delete process.env.UPSTASH_KV_REST_API_URL;
}

/** Render `service/cacheKey`, reading the cache exactly as a route now does. */
function render(
	service: string,
	cacheKey: string,
	produce: () => Promise<string>,
	extra: { deadlineMs?: number } = {},
) {
	return renderWithFallback({
		service,
		cacheKey,
		freshSeconds: 600,
		cached: null,
		produce,
		...extra,
	});
}

/** As {@link render}, but for the cases that seed a stale entry first. */
async function renderWithSeeded(
	service: string,
	cacheKey: string,
	seededSvg: string,
	produce: () => Promise<string>,
	extra: { deadlineMs?: number } = {},
) {
	await setCachedRender(service, cacheKey, seededSvg, 0);
	return renderWithFallback({
		service,
		cacheKey,
		freshSeconds: 600,
		cached: await getCachedRender(service, cacheKey),
		produce,
		...extra,
	});
}

describe("renderCacheKey", () => {
	it("ignores ?debug and ?cache so one URL family shares one render", () => {
		expect(renderCacheKey(new URL("https://x/api/stats?username=alice"))).toBe(
			renderCacheKey(
				new URL("https://x/api/stats?username=alice&debug=1&cache=60"),
			),
		);
	});

	it("ignores underscore-prefixed probes so they cannot evict a card", () => {
		expect(
			renderCacheKey(new URL("https://x/api/stats?username=alice&_cb=abc")),
		).toBe(renderCacheKey(new URL("https://x/api/stats?username=alice")));
	});

	it("keeps params that change the rendered card", () => {
		expect(
			renderCacheKey(new URL("https://x/api/stats?username=alice")),
		).not.toBe(
			renderCacheKey(new URL("https://x/api/stats?username=alice&theme=dark")),
		);
	});

	it("is order-insensitive so equivalent URLs collapse to one entry", () => {
		expect(renderCacheKey(new URL("https://x/api/stats?a=1&b=2"))).toBe(
			renderCacheKey(new URL("https://x/api/stats?b=2&a=1")),
		);
	});

	it("treats ?user= and ?username= as the same card", () => {
		expect(renderCacheKey(new URL("https://x/api/streak?user=alice"))).toBe(
			renderCacheKey(new URL("https://x/api/streak?username=alice")),
		);
	});

	it("keeps both spellings when they disagree", () => {
		expect(
			renderCacheKey(new URL("https://x/api/streak?user=alice&username=bob")),
		).not.toBe(renderCacheKey(new URL("https://x/api/streak?username=alice")));
	});

	it("omits the question mark when there is no query", () => {
		expect(renderCacheKey(new URL("https://x/api/stats"))).toBe("/api/stats");
	});
});

describe("refresh hint", () => {
	it("only refreshes an existing card after five hours", () => {
		const url = new URL("https://x/api/stats?username=alice&_refresh=1");
		const entry = (ageMs: number) => ({
			svg: "<svg/>",
			storedAtMs: Date.now() - ageMs,
			freshUntilMs: Date.now() + 60_000,
		});
		expect(shouldRefreshRender(url, null)).toBe(false);
		expect(shouldRefreshRender(url, entry(60_000))).toBe(false);
		expect(shouldRefreshRender(url, entry(6 * 60 * 60_000))).toBe(true);
		url.searchParams.delete("_refresh");
		expect(shouldRefreshRender(url, entry(6 * 60 * 60_000))).toBe(false);
	});
});

describe("renderBudgetMs", () => {
	afterEach(() => {
		delete process.env.RENDER_DEADLINE_MS;
		delete process.env.RENDER_CEILING_MS;
	});

	it("keeps a short budget when a cached body can be served instead", () => {
		expect(renderBudgetMs(true)).toBe(RENDER_DEADLINE_MS);
	});

	it("allows the real card to finish when there is nothing to fall back on", () => {
		expect(renderBudgetMs(false)).toBe(RENDER_CEILING_MS);
	});

	it("stays inside GitHub Camo's 10s fetch timeout", () => {
		// A budget at or above Camo's limit converts a slow render into a blank
		// embed, which is the failure this whole cache exists to prevent.
		expect(RENDER_CEILING_MS).toBeLessThan(10_000);
		expect(RENDER_DEADLINE_MS).toBeLessThan(RENDER_CEILING_MS);
	});

	it("leaves room for the platform overhead behind the response", () => {
		// The platform's own overhead - cold start, routing - is invisible to
		// the handler and measured 0.4-1.4s on the no-work health route. The
		// budget has to fit under Camo's window with that margin, or the
		// response can arrive after the embedder stopped waiting.
		expect(RENDER_CEILING_MS).toBeLessThanOrEqual(10_000 - 1500);
	});

	it("subtracts the time the request already spent from the budget", () => {
		// The budget is a contract with the embedder about the whole response,
		// so the cache lookup and the PAT bootstrap count against it.
		const started = Date.now();
		expect(remainingRenderBudget(started, true)).toBeLessThanOrEqual(
			RENDER_DEADLINE_MS,
		);
		expect(remainingRenderBudget(started - 500, true)).toBeLessThan(
			RENDER_DEADLINE_MS,
		);
	});

	it("gives a request that already overran its budget no time at all", () => {
		expect(remainingRenderBudget(Date.now() - 60_000, true)).toBe(0);
		expect(remainingRenderBudget(Date.now() - 60_000, false)).toBe(0);
	});

	it("rejects an exhausted deadline instead of waiting without a limit", async () => {
		const deadline = withDeadline(new Promise<never>(() => {}), 0);
		try {
			await expect(deadline.settled).rejects.toThrow(
				"render deadline exceeded after 0ms",
			);
		} finally {
			deadline.dispose();
		}
	});

	it("is overridable per deployment and ignores garbage values", () => {
		try {
			process.env.RENDER_DEADLINE_MS = "1200";
			process.env.RENDER_CEILING_MS = "9200";
			expect(renderBudgetMs(true)).toBe(1200);
			expect(renderBudgetMs(false)).toBe(9200);
			process.env.RENDER_CEILING_MS = "not-a-number";
			expect(renderBudgetMs(false)).toBe(RENDER_CEILING_MS);
		} finally {
			delete process.env.RENDER_DEADLINE_MS;
			delete process.env.RENDER_CEILING_MS;
		}
	});
});

describe("renderWithFallback", () => {
	beforeEach(() => {
		clearRenderMemory();
		clearKvEnv();
	});

	afterEach(() => {
		clearKvEnv();
		vi.unstubAllGlobals();
		clearRenderMemory();
	});

	it("renders, reports `miss`, and caches the body", async () => {
		const key = "/api/stats?username=alice";
		const out = await render("stats", key, async () => "<svg>fresh</svg>");

		expect(out.status).toBe("miss");
		expect(out.svg).toBe("<svg>fresh</svg>");
		expect(out.ageMs).toBe(0);
		expect((await getCachedRender("stats", key))?.svg).toBe("<svg>fresh</svg>");
	});

	it("serves a fresh cached render without running the producer", async () => {
		const key = "/api/stats?username=bob";
		await setCachedRender("stats", key, "<svg>cached</svg>", 600);
		const produce = vi.fn(async () => "<svg>fresh</svg>");

		const out = await renderWithFallback({
			service: "stats",
			cacheKey: key,
			freshSeconds: 600,
			cached: await getCachedRender("stats", key),
			produce,
		});

		expect(out.status).toBe("hit");
		expect(out.svg).toBe("<svg>cached</svg>");
		expect(produce).not.toHaveBeenCalled();
	});

	it("refreshes a fresh entry on request and preserves it if rendering fails", async () => {
		const key = "/api/stats?username=warm";
		await setCachedRender("stats", key, "<svg>previous</svg>", 600);
		const cached = await getCachedRender("stats", key);
		const failure = await renderWithFallback({
			service: "stats",
			cacheKey: key,
			freshSeconds: 600,
			cached,
			refresh: true,
			produce: async () => {
				throw new Error("upstream down");
			},
		});
		expect(failure.status).toBe("stale");
		expect(failure.svg).toBe("<svg>previous</svg>");
		expect((await getCachedRender("stats", key))?.svg).toBe(
			"<svg>previous</svg>",
		);

		const success = await renderWithFallback({
			service: "stats",
			cacheKey: key,
			freshSeconds: 600,
			cached,
			refresh: true,
			produce: async () => "<svg>new</svg>",
		});
		expect(success.status).toBe("miss");
		expect((await getCachedRender("stats", key))?.svg).toBe("<svg>new</svg>");
	});

	it("falls back to the previous render when the producer throws", async () => {
		const out = await renderWithSeeded(
			"stats",
			"/api/stats?username=carol",
			"<svg>previous</svg>",
			async () => {
				throw new Error("upstream down");
			},
		);

		expect(out.status).toBe("stale");
		expect(out.svg).toBe("<svg>previous</svg>");
		expect(out.deadlineExceeded).toBe(false);
	});

	it("falls back to the previous render when the producer overruns its deadline", async () => {
		const out = await renderWithSeeded(
			"stats",
			"/api/stats?username=dave",
			"<svg>previous</svg>",
			() => new Promise<string>(() => {}),
			{ deadlineMs: 20 },
		);

		expect(out.status).toBe("stale");
		expect(out.deadlineExceeded).toBe(true);
	});

	it("waits longer when there is nothing cached, so the real card wins", async () => {
		// The regression: a single 3500ms budget sat inside the cold fetch
		// distribution, so roughly a quarter of cold renders returned an error
		// card instead of a card.
		const key = "/api/stats?username=slow";
		let elapsed = 0;
		const out = await renderWithFallback({
			service: "stats",
			cacheKey: key,
			freshSeconds: 600,
			cached: null,
			produce: async () => {
				await new Promise((r) => setTimeout(r, 60));
				elapsed = Date.now();
				return "<svg>eventually</svg>";
			},
			// Far beyond the stale budget, but under the ceiling.
			deadlineMs: RENDER_CEILING_MS,
		});

		expect(out.status).toBe("miss");
		expect(out.svg).toBe("<svg>eventually</svg>");
		expect(elapsed).toBeGreaterThan(RENDER_DEADLINE_MS / 2);
	});

	it("releases the slot of a hung producer so later requests can retry", async () => {
		const key = "/api/stats?username=hung";
		const hung = await renderWithSeeded(
			"stats",
			key,
			"<svg>previous</svg>",
			() => new Promise<string>(() => {}),
			{ deadlineMs: 20 },
		);
		expect(hung.status).toBe("stale");
		// Otherwise every later request joins the hung attempt and is served the
		// same stale body forever.
		expect(inFlightCount()).toBe(0);

		const retried = await renderWithFallback({
			service: "stats",
			cacheKey: key,
			freshSeconds: 600,
			cached: await getCachedRender("stats", key),
			produce: async () => "<svg>recovered</svg>",
			deadlineMs: 500,
		});
		expect(retried.status).toBe("miss");
		expect(retried.svg).toBe("<svg>recovered</svg>");
	});

	it("does not persist a timed-out render after its retry succeeds", async () => {
		const kv = fakeKv();
		vi.stubGlobal("fetch", kv.impl);
		process.env.UPSTASH_REST_URL = KV_URL;
		process.env.UPSTASH_REST_TOKEN = "token";
		const key = "/api/stats?username=out-of-order";
		const late = Promise.withResolvers<string>();
		const started = Promise.withResolvers<void>();
		const first = render(
			"stats",
			key,
			() => {
				started.resolve();
				return late.promise;
			},
			{ deadlineMs: 0 },
		);
		await started.promise;
		await expect(first).rejects.toThrow("render deadline exceeded");

		const newer = "<svg>retry</svg>";
		await render("stats", key, async () => newer);
		late.resolve("<svg>older</svg>");
		await new Promise<void>((resolve) => setImmediate(resolve));

		expect((await getCachedRender("stats", key))?.svg).toBe(newer);
		expect(kv.calls.filter(([command]) => command === "SET")).toHaveLength(1);
		clearRenderMemory();
		expect((await getCachedRender("stats", key))?.svg).toBe(newer);
	});

	it("lets a late render warm the cache when no retry has replaced it", async () => {
		const key = "/api/stats?username=late-without-retry";
		const late = Promise.withResolvers<string>();
		const attempt = render("stats", key, () => late.promise, { deadlineMs: 0 });
		await expect(attempt).rejects.toThrow("render deadline exceeded");

		late.resolve("<svg>late but current</svg>");
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect((await getCachedRender("stats", key))?.svg).toBe(
			"<svg>late but current</svg>",
		);
	});

	it("discards a render that finishes after the late-write window", async () => {
		vi.stubEnv("RENDER_CEILING_MS", "1000");
		vi.useFakeTimers();
		try {
			const key = "/api/stats?username=expired-attempt";
			const late = Promise.withResolvers<string>();
			const attempt = render("stats", key, () => late.promise, {
				deadlineMs: 0,
			});
			await expect(attempt).rejects.toThrow("render deadline exceeded");

			await vi.advanceTimersByTimeAsync(1000);
			late.resolve("<svg>expired attempt</svg>");
			await vi.advanceTimersByTimeAsync(0);
			expect(await getCachedRender("stats", key)).toBeNull();
		} finally {
			vi.useRealTimers();
			vi.unstubAllEnvs();
		}
	});

	it("keeps sharing a render while its KV write is pending", async () => {
		process.env.UPSTASH_REST_URL = KV_URL;
		process.env.UPSTASH_REST_TOKEN = "token";
		const kv = fakeKv();
		const writing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
			writing.resolve();
			await release.promise;
			return kv.impl(url, init);
		});
		const key = "/api/stats?username=write-pending";
		const body = "<svg>current</svg>";
		const first = render("stats", key, async () => body);
		await writing.promise;

		const retry = vi.fn(async () => "<svg>duplicate</svg>");
		await expect(
			render("stats", key, retry, { deadlineMs: 0 }),
		).rejects.toThrow("render deadline exceeded");
		const joined = render("stats", key, retry);
		release.resolve();

		expect((await first).svg).toBe(body);
		expect((await joined).svg).toBe(body);
		expect(retry).not.toHaveBeenCalled();
		expect(kv.calls.filter(([command]) => command === "SET")).toHaveLength(1);
	});

	it("rethrows when the producer fails and nothing is cached", async () => {
		await expect(
			render("stats", "/api/stats?username=nobody", async () => {
				throw new Error("upstream down");
			}),
		).rejects.toThrow("upstream down");
	});

	it("treats an empty render as a failure rather than caching nothing", async () => {
		const out = await renderWithSeeded(
			"stats",
			"/api/stats?username=erin",
			"<svg>previous</svg>",
			async () => "",
		);
		expect(out.status).toBe("stale");
		expect(out.svg).toBe("<svg>previous</svg>");
	});

	it("coalesces concurrent renders of the same card into one producer call", async () => {
		const key = "/api/stats?username=frank";
		let calls = 0;
		const produce = vi.fn(async () => {
			calls += 1;
			await new Promise((r) => setTimeout(r, 5));
			return "<svg>coalesced</svg>";
		});
		const one = () =>
			renderWithFallback({
				service: "stats",
				cacheKey: key,
				freshSeconds: 600,
				cached: null,
				produce,
			});

		const results = await Promise.all([one(), one(), one()]);

		expect(calls).toBe(1);
		expect(produce).toHaveBeenCalledTimes(1);
		for (const out of results) expect(out.svg).toBe("<svg>coalesced</svg>");
		expect(inFlightCount()).toBe(0);
	});

	it("does not coalesce different cards", async () => {
		let calls = 0;
		const produce = async () => {
			calls += 1;
			await new Promise((r) => setTimeout(r, 5));
			return `<svg>${calls}</svg>`;
		};
		await Promise.all([
			render("stats", "/api/stats?username=a", produce),
			render("stats", "/api/stats?username=b", produce),
		]);
		expect(calls).toBe(2);
	});

	it("returns producer headers only when it actually rendered", async () => {
		const key = "/api/streak?user=grace";
		const produced = await renderWithFallback({
			service: "streak",
			cacheKey: key,
			freshSeconds: 600,
			cached: null,
			produce: async () => ({
				svg: "<svg>local</svg>",
				headers: { "X-Streak-Renderer": "local" },
			}),
		});
		expect(produced.headers).toEqual({ "X-Streak-Renderer": "local" });

		const hit = await renderWithFallback({
			service: "streak",
			cacheKey: key,
			freshSeconds: 600,
			cached: await getCachedRender("streak", key),
			produce: async () => {
				throw new Error("must not run");
			},
		});
		// No producer ran, so claiming which renderer won would be a lie.
		expect(hit.headers).toEqual({});
	});

	it("reads and writes KV so renders survive across instances", async () => {
		const kv = fakeKv();
		vi.stubGlobal("fetch", kv.impl);
		process.env.UPSTASH_REST_URL = KV_URL;
		process.env.UPSTASH_REST_TOKEN = "token";

		const key = "/api/stats?username=heidi";
		let time = Date.now();
		const clock = vi.spyOn(Date, "now").mockImplementation(() => time++);
		try {
			await setCachedRender("stats", key, "<svg>kv</svg>", 600);
		} finally {
			clock.mockRestore();
		}
		const memory = await getCachedRender("stats", key);
		clearRenderMemory();

		expect(memory?.svg).toBe("<svg>kv</svg>");
		expect(await getCachedRender("stats", key)).toEqual(memory);
		expect(kv.calls.some((c) => c[0] === "SET")).toBe(true);
		expect(kv.calls.some((c) => c[0] === "GET")).toBe(true);
	});

	it("keeps a newer render when a delayed KV read returns an older snapshot", async () => {
		process.env.UPSTASH_REST_URL = KV_URL;
		process.env.UPSTASH_REST_TOKEN = "token";
		const kv = fakeKv();
		vi.stubGlobal("fetch", kv.impl);
		const key = "/api/stats?username=delayed-read";
		await setCachedRender("stats", key, "<svg>older</svg>", 600);
		clearRenderMemory();

		const reading = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
			const response = await kv.impl(url, init);
			if (JSON.parse(String(init.body))[0] === "GET") {
				reading.resolve();
				await release.promise;
			}
			return response;
		});
		const delayed = getCachedRender("stats", key);
		await reading.promise;
		await setCachedRender("stats", key, "<svg>newer</svg>", 600);
		release.resolve();

		expect((await delayed)?.svg).toBe("<svg>newer</svg>");
		expect((await getCachedRender("stats", key))?.svg).toBe("<svg>newer</svg>");
	});

	it("rejects a KV render beyond its stale window even if Redis still has it", async () => {
		process.env.UPSTASH_REST_URL = KV_URL;
		process.env.UPSTASH_REST_TOKEN = "token";
		const kv = fakeKv();
		vi.stubGlobal("fetch", kv.impl);
		const key = "/api/stats?username=expired-kv";
		await setCachedRender("stats", key, "<svg>expired</svg>", 600);
		const ttl = Number(kv.calls[0]?.[4]);
		expect(ttl).toBeGreaterThan(600);
		const now = vi
			.spyOn(Date, "now")
			.mockReturnValue(Date.now() + ttl * 1000 + 1);
		try {
			expect(await getCachedRender("stats", key)).toBeNull();
			expect(kv.calls.at(-1)?.[0]).toBe("GET");
		} finally {
			now.mockRestore();
		}
	});

	it.each(["stats", "top-langs"])(
		"ignores legacy KV renders for %s",
		async (service) => {
			const kv = fakeKv();
			vi.stubGlobal("fetch", kv.impl);
			process.env.UPSTASH_REST_URL = KV_URL;
			process.env.UPSTASH_REST_TOKEN = "token";

			const cacheKey = `/api/${service}?username=heidi`;
			const namespace = (
				process.env.PAT_STORE_NAMESPACE || "zinnia"
			).toLowerCase();
			const digest = createHash("sha1")
				.update(cacheKey)
				.digest("hex")
				.slice(0, 24);
			kv.store.set(
				`${namespace}:rc:${service}:${digest}`,
				JSON.stringify({
					v: 1,
					ts: Date.now(),
					fresh: 600,
					svg: "<svg>legacy</svg>",
				}),
			);

			expect(await getCachedRender(service, cacheKey)).toBeNull();
		},
	);

	it("degrades to fetching when KV is unreachable", async () => {
		vi.stubGlobal("fetch", async () => new Response("nope", { status: 500 }));
		process.env.UPSTASH_REST_URL = KV_URL;
		process.env.UPSTASH_REST_TOKEN = "token";

		const out = await render(
			"stats",
			"/api/stats?username=ivan",
			async () => "<svg>fetched</svg>",
		);
		expect(out.status).toBe("miss");
		expect(out.svg).toBe("<svg>fetched</svg>");
	});

	it("ignores a KV entry whose payload is not a usable render", async () => {
		// The env must be set here, not inside the stub: credentials resolve
		// before `fetch` is ever called, so a stub that set them would never run
		// and the case would pass for the wrong reason.
		process.env.UPSTASH_REST_URL = KV_URL;
		process.env.UPSTASH_REST_TOKEN = "token";
		const bodies = [
			'{"v":1,"svg":""}',
			'{"v":2,"ts":1,"fresh":1,"svg":"<svg/>"}',
			'{"v":1,"fresh":1}',
			"not json",
		];
		for (const body of bodies) {
			vi.stubGlobal(
				"fetch",
				async () =>
					new Response(JSON.stringify({ result: body }), {
						status: 200,
						headers: { "content-type": "application/json" },
					}),
			);
			expect(
				await getCachedRender("stats", "/api/stats?username=judy"),
				`payload: ${body}`,
			).toBeNull();
		}
	});

	it("is a no-op when RENDER_CACHE is off", async () => {
		process.env.RENDER_CACHE = "0";
		try {
			const key = "/api/stats?username=kyle";
			await setCachedRender("stats", key, "<svg>stored</svg>", 600);
			expect(await getCachedRender("stats", key)).toBeNull();
			const out = await render("stats", key, async () => "<svg>live</svg>");
			expect(out.status).toBe("miss");
			expect(out.svg).toBe("<svg>live</svg>");
		} finally {
			process.env.RENDER_CACHE = "1";
		}
	});
});

describe("response helpers", () => {
	it("caps hits at whole seconds remaining without changing miss or stale TTLs", () => {
		const now = vi.spyOn(Date, "now").mockReturnValue(10_000);
		try {
			const hit = { status: "hit", freshUntilMs: 12_900 } as const;
			expect(ttlForOutcome(hit, 86400)).toBe(2);
			expect(ttlForOutcome(hit, 1)).toBe(1);
			expect(ttlForOutcome({ ...hit, freshUntilMs: 10_900 }, 86400)).toBe(0);
			expect(ttlForOutcome({ status: "miss" }, 120)).toBe(120);
			expect(ttlForOutcome({ status: "stale" }, 86400)).toBe(
				STALE_SERVE_SECONDS,
			);
		} finally {
			now.mockRestore();
		}
	});

	it("records the tier on the response", () => {
		const headers: Record<string, string> = {};
		markCacheStatus({ setHeader: (k, v) => (headers[k] = v) }, "stale");
		expect(headers["X-Cache-Status"]).toBe("stale");
	});
});
