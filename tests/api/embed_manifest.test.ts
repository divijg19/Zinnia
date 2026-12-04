import type { VercelRequest, VercelResponse } from "@vercel/node";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	checkCardResponse,
	inspectSvg,
	loadManifest,
} from "../../scripts/lib/embed-contract.js";
import { headerValue, makeReq, makeRes } from "../_testShim";

/**
 * The embed contract, checked against the URLs that are actually embedded.
 *
 * `config/embeds.json` is the manifest of the cards in the GitHub profile
 * README. The smoke script checks those cards against a live origin, but it
 * needs a deployment and a token, so it cannot run on every pull request.
 * This suite is the same contract, in process: for every card in the
 * manifest, the route that serves it is driven with a mocked upstream and has
 * to answer with a renderable card.
 *
 * A card that nobody covers fails the suite, so the manifest cannot grow past
 * the contract coverage.
 */

const CARD_SVG =
	'<svg xmlns="http://www.w3.org/2000/svg" width="495" height="195" viewBox="0 0 495 195" role="img" aria-label="card"><title>card</title><rect width="100%" height="100%" fill="#ffffff"/></svg>';

const fetchStats = vi.hoisted(() => vi.fn());
vi.mock("../../stats/src/fetchers/stats", () => ({ fetchStats }));

const fetchTopLanguages = vi.hoisted(() => vi.fn());
vi.mock("../../stats/src/fetchers/top-languages", () => ({
	fetchTopLanguages,
}));

const loaderMocks = vi.hoisted(() => ({
	resolveCompiledHandler: vi.fn(),
	importByPath: vi.fn(),
}));

vi.mock("../../lib/loader/index.js", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	return {
		...actual,
		resolveCompiledHandler: loaderMocks.resolveCompiledHandler,
		importByPath: loaderMocks.importByPath,
	};
});

/** The stats payload the stats card renders from. */
const STATS_FIXTURE = {
	name: "Alice",
	totalStars: 1,
	totalCommits: 2,
	totalIssues: 3,
	totalPRs: 4,
	totalPRsMerged: 0,
	mergedPRsPercentage: 0,
	totalReviews: 0,
	totalDiscussionsStarted: 0,
	totalDiscussionsAnswered: 0,
	contributedTo: 0,
	rank: { level: "C", percentile: 50 },
};

/** The language payload the top-languages card renders from. */
const TOPLANGS_FIXTURE = {
	TypeScript: { name: "TypeScript", color: "#3178c6", size: 45000 },
	Python: { name: "Python", color: "#3572A5", size: 15000 },
};

/** A route handler, as the api/ modules export them. */
type RouteHandler = (
	req: VercelRequest,
	res: VercelResponse,
) => Promise<unknown>;

/**
 * The route that serves each card, keyed by the route name in the manifest's
 * path. A manifest entry whose route has no driver fails the suite.
 *
 * The imports are static on purpose: Vite cannot resolve a dynamic import
 * built from a template literal.
 */
const DRIVERS: Record<string, () => Promise<RouteHandler>> = {
	stats: async () =>
		(await import("../../api/stats.js")).default as RouteHandler,
	"top-langs": async () =>
		(await import("../../api/top-langs.js")).default as RouteHandler,
	streak: async () =>
		(await import("../../api/streak.js")).default as RouteHandler,
	trophy: async () =>
		(await import("../../api/trophy.js")).default as RouteHandler,
	leetcode: async () =>
		(await import("../../api/leetcode.js")).default as RouteHandler,
};

/** The route a manifest path is served by, e.g. `/api/stats?...` -> `stats`. */
function routeOf(path: string): string {
	const match = /^\/api\/([^/?]+)/.exec(path);
	return match?.[1] ?? "";
}

describe("the embedded cards answer the embed contract", () => {
	beforeEach(() => {
		vi.resetModules();
		fetchStats.mockReset();
		fetchTopLanguages.mockReset();
		loaderMocks.resolveCompiledHandler.mockReset();
		loaderMocks.importByPath.mockReset();

		delete process.env.UPSTASH_REST_URL;
		delete process.env.UPSTASH_REST_TOKEN;
		process.env.PAT_1 = "ghp_test_token";

		fetchStats.mockResolvedValue(STATS_FIXTURE);
		fetchTopLanguages.mockResolvedValue(TOPLANGS_FIXTURE);
		loaderMocks.resolveCompiledHandler.mockReturnValue("/fake/renderer.js");
		loaderMocks.importByPath.mockResolvedValue({
			renderForUser: async () => ({
				status: 200,
				body: CARD_SVG,
				contentType: "image/svg+xml",
			}),
			renderLocalTrophy: async () => CARD_SVG,
			Generator: class {
				verbose = false;
				async generate() {
					return CARD_SVG;
				}
			},
		});
	});

	it("covers every card in the manifest", async () => {
		const manifest = await loadManifest("config/embeds.json");
		expect(manifest.embeds.length).toBeGreaterThan(0);
		for (const embed of manifest.embeds) {
			const route = routeOf(embed.path);
			expect(
				DRIVERS[route],
				`the manifest card '${embed.name}' (${route}) has no contract driver`,
			).toBeDefined();
		}
	});

	it("authorizes the longer budget only for authenticated manifest diagnostics", async () => {
		const { authorizeEmbedRefresh } = await import(
			"../../lib/embed-refresh.js"
		);
		const manifest = await loadManifest("config/embeds.json");
		vi.stubEnv("EMBEDS_REFRESH_TOKEN", "fixture-refresh-token");
		try {
			for (const embed of manifest.embeds) {
				const card = new URL(
					`${embed.path}&debug=1&_refresh=1`,
					manifest.baseUrl,
				);
				const route = card.pathname;
				const res = makeRes();
				const authorize = (token: string) =>
					authorizeEmbedRefresh(
						makeReq(card.href, {
							"x-zinnia-refresh-token": token,
						}) as unknown as VercelRequest,
						res as unknown as VercelResponse,
						card,
						route,
					);
				expect(authorize("incorrect")).toBe(false);
				expect(authorize("fixture-refresh-token")).toBe(true);
				card.searchParams.set("username", "not-in-the-manifest");
				expect(authorize("fixture-refresh-token")).toBe(false);
			}
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it.each([true, false])(
		"serves readers on the short deadline during maintenance (refresh succeeds: %s)",
		async (succeeds) => {
			const { default: handler } = await import("../../api/trophy.js");
			const { getCachedRender, renderCacheKey, setCachedRender } = await import(
				"../../lib/render-cache.js"
			);
			const path = (await loadManifest("config/embeds.json")).embeds.find(
				(embed) => embed.name === "trophy",
			)?.path;
			if (!path) throw new Error("missing Trophy card");
			const key = renderCacheKey(new URL(path, "https://test.invalid"));
			const newSvg = CARD_SVG.replace(
				"<title>card</title>",
				"<title>refreshed</title>",
			);
			const started = Promise.withResolvers<void>();
			const render = Promise.withResolvers<string>();
			const renderLocalTrophy = vi.fn(() => {
				started.resolve();
				return render.promise;
			});
			loaderMocks.importByPath.mockResolvedValue({ renderLocalTrophy });
			vi.stubEnv("RENDER_CACHE", "1");
			vi.stubEnv("EMBEDS_REFRESH_TOKEN", "fixture-refresh-token");
			vi.stubEnv("RENDER_DEADLINE_MS", "50");
			vi.stubEnv("RENDER_CEILING_MS", "500");
			vi.useFakeTimers();
			try {
				await setCachedRender("trophy", key, CARD_SVG, 0);
				const maintenance = makeRes();
				const maintenanceDone = handler(
					makeReq(`${path}&debug=1&_refresh=1`, {
						"x-zinnia-refresh-token": "fixture-refresh-token",
					}) as unknown as VercelRequest,
					maintenance as unknown as VercelResponse,
				);
				await started.promise;
				const reader = makeRes();
				const readerDone = handler(
					makeReq(path, {
						"x-zinnia-refresh-token": "incorrect",
					}) as unknown as VercelRequest,
					reader as unknown as VercelResponse,
				);
				await vi.advanceTimersByTimeAsync(60);
				await readerDone;
				expect(reader._body()).toBe(CARD_SVG);
				expect(headerValue(reader, "X-Cache-Status")).toBe("stale");
				expect(headerValue(reader, "X-Zinnia-Refresh")).toBeUndefined();
				expect(maintenance.send).not.toHaveBeenCalled();

				if (succeeds) render.resolve(newSvg);
				else render.reject(new Error("upstream failed"));
				await maintenanceDone;
				expect(headerValue(maintenance, "X-Zinnia-Refresh")).toBe(
					"authenticated",
				);
				expect(headerValue(maintenance, "Cache-Control")).toBe("no-store");
				expect(JSON.parse(maintenance._body()).cache.status).toBe(
					succeeds ? "miss" : "stale",
				);
				expect((await getCachedRender("trophy", key))?.svg).toBe(
					succeeds ? newSvg : CARD_SVG,
				);
				expect(renderLocalTrophy).toHaveBeenCalledOnce();
			} finally {
				vi.useRealTimers();
				vi.unstubAllEnvs();
			}
		},
	);

	it.each(["", "1"])(
		"answers every embedded card with EMBED_LOCK=%j",
		async (lock) => {
			const previous = process.env.EMBED_LOCK;
			process.env.EMBED_LOCK = lock;
			try {
				const manifest = await loadManifest("config/embeds.json");
				for (const embed of manifest.embeds) {
					const route = routeOf(embed.path);
					const driver = DRIVERS[route];
					if (!driver) {
						throw new Error(
							`no contract driver for '${embed.name}' (${route})`,
						);
					}
					const handler = await driver();
					const res = makeRes();
					const started = Date.now();
					await handler(
						makeReq(
							lock ? `${embed.path}&_cb=probe&_refresh=1` : embed.path,
						) as unknown as VercelRequest,
						res as unknown as VercelResponse,
					);
					const ms = Date.now() - started;
					const body = String(res.send.mock.calls[0]?.[0] ?? "");

					const problems = checkCardResponse({
						status: res._status(),
						contentType: headerValue(res, "content-type") ?? "",
						etag: headerValue(res, "etag") ?? "",
						cacheControl: headerValue(res, "cache-control") ?? "",
						body,
						ms,
						budgetMs: 5000,
					});
					expect(
						problems,
						`${embed.name} (${embed.path}): ${problems.join("; ")}`,
					).toEqual([]);
				}
			} finally {
				if (previous === undefined) delete process.env.EMBED_LOCK;
				else process.env.EMBED_LOCK = previous;
			}
		},
	);

	it("denies unlisted accounts on every route before cache or renderer work", async () => {
		vi.stubEnv("EMBED_LOCK", "1");
		vi.stubEnv("RENDER_CACHE", "1");
		vi.stubEnv("UPSTASH_REST_URL", "https://kv.test");
		vi.stubEnv("UPSTASH_REST_TOKEN", "test-token");
		const kvFetch = vi.fn();
		vi.stubGlobal("fetch", kvFetch);
		try {
			for (const [route, driver] of Object.entries(DRIVERS)) {
				const handler = await driver();
				const res = makeRes();
				await handler(
					makeReq(
						`/api/${route}?username=someone-else&_cb=probe`,
					) as unknown as VercelRequest,
					res as unknown as VercelResponse,
				);
				expect(res._status()).toBe(200);
				expect(res._body()).toContain("ZINNIA_ERR:EMBED_LOCKED");
				expect(headerValue(res, "content-type")).toContain("image/svg+xml");
				expect(headerValue(res, "cache-control")).toBe("no-store");
			}
			expect(kvFetch).not.toHaveBeenCalled();
			expect(fetchStats).not.toHaveBeenCalled();
			expect(fetchTopLanguages).not.toHaveBeenCalled();
			expect(loaderMocks.importByPath).not.toHaveBeenCalled();
		} finally {
			vi.unstubAllGlobals();
			vi.unstubAllEnvs();
		}
	});

	it.each(["offline", "read-only", "slow"])(
		"all five cards still render with %s Redis",
		async (mode) => {
			vi.stubEnv("RENDER_CACHE", "1");
			vi.stubEnv("KV_REST_API_URL", "https://kv.test");
			vi.stubEnv("KV_REST_API_TOKEN", "fixture");
			const redis = vi.fn(async (_url: string, init: RequestInit) => {
				if (mode === "offline") throw new Error("Redis offline");
				if (mode === "slow") {
					await new Promise<void>((_, reject) => {
						init.signal?.addEventListener(
							"abort",
							() => reject(init.signal?.reason),
							{ once: true },
						);
					});
				}
				const [command] = JSON.parse(String(init.body));
				return command === "GET"
					? Response.json({ result: null })
					: Response.json({ error: "READONLY" });
			});
			vi.stubGlobal("fetch", redis);
			try {
				const manifest = await loadManifest("config/embeds.json");
				for (const embed of manifest.embeds) {
					const driver = DRIVERS[routeOf(embed.path)];
					if (!driver) throw new Error(`No route fixture for ${embed.name}`);
					const handler = await driver();
					let previous: string | undefined;
					for (const expected of ["miss", "hit"]) {
						const res = makeRes();
						await handler(
							makeReq(embed.path) as unknown as VercelRequest,
							res as unknown as VercelResponse,
						);
						expect(res._status()).toBe(200);
						const svg = res._body();
						expect(inspectSvg(svg)).toEqual([]);
						if (previous !== undefined) expect(svg).toBe(previous);
						previous = svg;
						expect(headerValue(res, "X-Cache-Status")).toBe(expected);
					}
				}
				expect(redis).toHaveBeenCalled();
			} finally {
				vi.unstubAllGlobals();
				vi.unstubAllEnvs();
			}
		},
	);
});
