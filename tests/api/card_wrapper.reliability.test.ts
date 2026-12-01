import type { VercelRequest, VercelResponse } from "@vercel/node";
import { afterEach, describe, expect, it, type Mock, vi } from "vitest";
import type { TestResponse } from "../_testShim";
import {
	makeReq as makeShimReq,
	makeRes as makeShimRes,
	required,
	restorePatEnv,
	snapshotPatEnv,
} from "../_testShim";

/**
 * The reliability contract of the card routes.
 *
 * The stats and top-langs routes are the same handler with a different
 * service behind it, so their contract is one contract. These cases run
 * against both, and the two suites they replaced were copies of each other
 * with the service swapped.
 */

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

const TOPLANGS_FIXTURE = {
	langs: [{ name: "TypeScript", color: "#3178c6", size: 123, count: 1 }],
	totalLanguageSize: 123,
};

vi.mock("../../stats/src/fetchers/stats", () => ({
	fetchStats: vi.fn(async () => STATS_FIXTURE),
}));

vi.mock("../../stats/src/fetchers/top-languages", () => ({
	fetchTopLanguages: vi.fn(async () => TOPLANGS_FIXTURE),
}));

vi.mock("../../stats/src/cards/stats", () => ({
	renderStatsCard: vi.fn(() => '<svg id="stats-rendered"></svg>'),
}));

vi.mock("../../stats/src/cards/top-languages", () => ({
	renderTopLanguages: vi.fn(() => '<svg id="toplangs-rendered"></svg>'),
}));

type ShimRes = VercelResponse &
	Pick<TestResponse, "_headers" | "_body" | "_status">;

function makeReq(urlPath: string): VercelRequest {
	return makeShimReq(urlPath) as unknown as VercelRequest;
}

function makeRes(): ShimRes {
	return makeShimRes() as unknown as ShimRes;
}

/** One card route, with the service-specific parts of the contract. */
type Route = {
	label: string;
	/** The route module, loaded fresh per case. */
	load: () => Promise<
		(req: VercelRequest, res: VercelResponse) => Promise<unknown>
	>;
	/** The URL the route is called with. */
	url: string;
	/** The marker the mocked renderer puts in the body. */
	rendered: string;
	/** The service name in the diagnostics payload. */
	service: string;
	/** The error code an empty render carries. */
	internalCode: string;
	/** The error code a missing PAT carries. */
	rateLimitCode: string;
	/** The mocked fetcher module and the export to drive. */
	fetcherModule: () => Promise<Record<string, Mock>>;
	fetchExport: string;
	/** The mocked card renderer module and the export to drive. */
	cardModule: () => Promise<Record<string, Mock>>;
	cardExport: string;
};

const ROUTES: Route[] = [
	{
		label: "/api/stats",
		load: async () => (await import("../../api/stats.js")).default,
		url: "/api/stats?username=alice&theme=watchdog",
		rendered: "stats-rendered",
		service: "stats",
		internalCode: "STATS_INTERNAL",
		rateLimitCode: "STATS_RATE_LIMIT",
		fetcherModule: async () =>
			(await import("../../stats/src/fetchers/stats.js")) as unknown as Record<
				string,
				Mock
			>,
		fetchExport: "fetchStats",
		cardModule: async () =>
			(await import("../../stats/src/cards/stats.js")) as unknown as Record<
				string,
				Mock
			>,
		cardExport: "renderStatsCard",
	},
	{
		label: "/api/top-langs",
		load: async () => (await import("../../api/top-langs.js")).default,
		url: "/api/top-langs?username=alice&theme=watchdog&layout=compact",
		rendered: "toplangs-rendered",
		service: "top-langs",
		internalCode: "TOP_LANGS_INTERNAL",
		rateLimitCode: "TOP_LANGS_RATE_LIMIT",
		fetcherModule: async () =>
			(await import(
				"../../stats/src/fetchers/top-languages.js"
			)) as unknown as Record<string, Mock>,
		fetchExport: "fetchTopLanguages",
		cardModule: async () =>
			(await import(
				"../../stats/src/cards/top-languages.js"
			)) as unknown as Record<string, Mock>,
		cardExport: "renderTopLanguages",
	},
];

for (const route of ROUTES) {
	describe(`${route.label} wrapper reliability`, () => {
		afterEach(() => {
			delete process.env.PAT_1;
			vi.unstubAllEnvs();
			vi.resetModules();
		});

		it("renders via fetcher + renderer", async () => {
			process.env.PAT_1 = "ghp_test_token";
			const handler = await route.load();
			const res = makeRes();
			await handler(makeReq(route.url), res);

			expect(res._status()).toBe(200);
			expect(res._body()).toContain("<svg");
			expect(res._body()).toContain(route.rendered);
			expect(res._headers.get("content-type") ?? "").toContain("image/svg");
		});

		it("uses the public cache and keeps deployment PAT precedence", async () => {
			const saved = snapshotPatEnv();
			try {
				// A sparse deployment pool no longer needs a temporary PAT_1 mirror.
				process.env.PAT_3 = "deployment-token";
				vi.stubEnv("RENDER_CACHE", "1");
				const handler = await route.load();
				const fetcher = await route.fetcherModule();
				const fetchData = required(
					fetcher[route.fetchExport],
					route.fetchExport,
				);
				fetchData.mockClear();
				const req = makeReq(route.url);
				Object.assign(req.headers, { authorization: "Bearer OTHERTOKEN" });
				const first = makeRes();
				await handler(req, first);
				const second = makeRes();
				await handler(makeReq(route.url), second);

				expect(fetchData).toHaveBeenCalledTimes(1);
				expect(fetchData.mock.calls[0]?.at(-1)).toBeUndefined();
				expect(first._headers.get("cache-control")).toContain("public");
				expect(second._headers.get("x-cache-status")).toBe("hit");
				expect(process.env.PAT_1).toBeUndefined();
			} finally {
				restorePatEnv(saved);
			}
		});

		it("stores deployment freshness independently of response TTL overrides", async () => {
			vi.stubEnv("RENDER_CACHE", "1");
			vi.stubEnv("PAT_1", "deployment-token");
			vi.stubEnv(
				`${route.service.toUpperCase().replace("-", "_")}_CACHE_SECONDS`,
				"300",
			);
			const now = vi.spyOn(Date, "now").mockReturnValue(10_000);
			try {
				const handler = await route.load();
				const fresh = makeRes();
				await handler(makeReq(`${route.url}&cache=10`), fresh);
				expect(fresh._headers.get("cache-control")).toContain(
					"max-age=10, s-maxage=10",
				);

				now.mockReturnValue(290_500);
				const hit = makeRes();
				await handler(makeReq(`${route.url}&cache=900`), hit);
				expect(hit._headers.get("x-cache-status")).toBe("hit");
				expect(hit._headers.get("cache-control")).toContain(
					"max-age=19, s-maxage=19",
				);
			} finally {
				now.mockRestore();
			}
		});

		it("keeps overlapping request credentials out of shared render state", async () => {
			const saved = snapshotPatEnv();
			try {
				vi.stubEnv("RENDER_CACHE", "1");
				const fetcher = await route.fetcherModule();
				const seen: unknown[] = [];
				const candidate =
					route.service === "stats" ? STATS_FIXTURE : TOPLANGS_FIXTURE;
				const release = Promise.withResolvers<void>();
				const started = Promise.withResolvers<void>();
				const fetchData = required(
					fetcher[route.fetchExport],
					route.fetchExport,
				);
				fetchData.mockImplementationOnce(async (...args: unknown[]) => {
					seen.push(args.at(-1));
					started.resolve();
					await release.promise;
					return candidate;
				});
				fetchData.mockImplementationOnce(async (...args: unknown[]) => {
					seen.push(args.at(-1));
					return candidate;
				});
				const handler = await route.load();
				const first = makeRes();
				const second = makeRes();
				const firstReq = makeReq(route.url);
				Object.assign(firstReq.headers, {
					authorization: "Bearer first-token",
				});
				const secondReq = makeReq(route.url);
				Object.assign(secondReq.headers, { "x-github-token": "second-token" });
				const pending = handler(firstReq, first);
				try {
					await Promise.race([started.promise, pending]);
					await handler(secondReq, second);
				} finally {
					release.resolve();
					await pending;
				}

				expect(seen).toEqual(["first-token", "second-token"]);
				expect(first._headers.get("cache-control")).toBe("private, no-store");
				expect(second._headers.get("cache-control")).toBe("private, no-store");
				expect(process.env.PAT_1).toBeUndefined();
				const anonymous = makeRes();
				await handler(makeReq(route.url), anonymous);
				expect(anonymous._body()).toContain(
					`ZINNIA_ERR:${route.rateLimitCode}`,
				);

				// A request PAT also bypasses existing public entries.
				const { renderCacheKey, setCachedRender } = await import(
					"../../lib/render-cache.js"
				);
				await setCachedRender(
					route.service,
					renderCacheKey(new URL(route.url, "http://localhost")),
					"<svg>previous public render</svg>",
					60,
				);
				const authenticated = makeRes();
				await handler(secondReq, authenticated);
				expect(authenticated._body()).toContain(route.rendered);
				expect(authenticated._headers.get("cache-control")).toBe(
					"private, no-store",
				);
			} finally {
				restorePatEnv(saved);
			}
		});

		it("keeps caller-authenticated errors private and redacts the token", async () => {
			const saved = snapshotPatEnv();
			const log = vi.spyOn(console, "error").mockImplementation(() => {});
			try {
				const fetcher = await route.fetcherModule();
				const failure = new Error("upstream rejected fake-request-secret");
				required(fetcher[route.fetchExport], route.fetchExport)
					.mockRejectedValueOnce(failure)
					.mockRejectedValueOnce(failure);
				const handler = await route.load();
				const headers = { authorization: "Bearer fake-request-secret" };
				const res = makeRes();
				await handler(
					makeShimReq(route.url, headers) as unknown as VercelRequest,
					res,
				);
				expect(res._headers.get("cache-control")).toBe("private, no-store");
				expect(res._body()).toContain(`ZINNIA_ERR:${route.internalCode}`);
				expect(JSON.stringify(log.mock.calls)).not.toContain(
					"fake-request-secret",
				);

				const debug = makeRes();
				await handler(
					makeShimReq(
						`${route.url}&debug=1`,
						headers,
					) as unknown as VercelRequest,
					debug,
				);
				expect(JSON.parse(debug._body()).error).toContain("[REDACTED]");
				expect(debug._body()).not.toContain("fake-request-secret");
			} finally {
				log.mockRestore();
				restorePatEnv(saved);
			}
		});

		it("does not emit auth-presence debug headers", async () => {
			process.env.PAT_1 = "ghp_test_token";
			const handler = await route.load();
			const req = makeReq(route.url);
			Object.assign(req.headers, { authorization: "Bearer TOKEN" });
			const res = makeRes();
			await handler(req, res);

			expect(res._headers.has("x-has-auth")).toBe(false);
			expect(res._headers.has("x-has-x-github-token")).toBe(false);
		});

		it(`reports ${route.rateLimitCode} when no PAT is configured`, async () => {
			const saved = snapshotPatEnv();
			try {
				const handler = await route.load();
				const res = makeRes();
				await handler(makeReq(route.url), res);

				expect(res._status()).toBe(200);
				expect(res._body()).toContain("<svg");
				expect(res._body()).toContain(`ZINNIA_ERR:${route.rateLimitCode}`);
			} finally {
				restorePatEnv(saved);
			}
		});

		it("sends an error SVG instead of an empty body", async () => {
			process.env.PAT_1 = "ghp_test_token";
			const card = await route.cardModule();
			vi.mocked(
				required(card[route.cardExport], route.cardExport),
			).mockImplementationOnce(() => "");
			const handler = await route.load();
			const res = makeRes();
			await handler(makeReq(route.url), res);

			expect(res._status()).toBe(200);
			expect(res._body()).toContain("<svg");
			expect(res._body()).not.toBe("");
			expect(res._body()).toContain(`ZINNIA_ERR:${route.internalCode}`);
			expect(res._headers.get("etag")).toMatch(/^".+"$/);
		});

		it("returns JSON diagnostics with ?debug=1 on success", async () => {
			process.env.PAT_1 = "ghp_test_token";
			const handler = await route.load();
			const res = makeRes();
			await handler(makeReq(`${route.url}&debug=1`), res);

			expect(res._status()).toBe(200);
			expect(res._headers.get("content-type")).toContain("application/json");
			expect(res._headers.get("cache-control")).toContain("no-store");
			const payload = JSON.parse(res._body());
			expect(payload.service).toBe(route.service);
			expect(payload.ok).toBe(true);
			expect(payload.stage).toBe("done");
			expect(payload.params.username).toBe("alice");
			expect(payload.validation).toEqual({
				username: true,
				patConfigured: true,
			});
			expect(typeof payload.timing.fetchMs).toBe("number");
			expect(typeof payload.timing.renderMs).toBe("number");
			expect(payload.render.bytes).toBeGreaterThan(0);
			expect(JSON.stringify(payload)).not.toContain("ghp_test_token");
		});

		it("returns JSON diagnostics with ?debug=1 on validation failure", async () => {
			const handler = await route.load();
			const res = makeRes();
			await handler(makeReq(`/api/${route.service}?debug=1`), res);

			expect(res._status()).toBe(200);
			expect(res._headers.get("content-type")).toContain("application/json");
			const payload = JSON.parse(res._body());
			expect(payload.ok).toBe(false);
			expect(payload.stage).toBe("validation");
			expect(payload.code).toBe("UNKNOWN");
		});

		it("returns JSON diagnostics with ?debug=1 on renderer error", async () => {
			process.env.PAT_1 = "ghp_test_token";
			const card = await route.cardModule();
			vi.mocked(
				required(card[route.cardExport], route.cardExport),
			).mockImplementationOnce(() => {
				throw new Error("boom");
			});
			const handler = await route.load();
			const res = makeRes();
			await handler(makeReq(`${route.url}&debug=true`), res);

			expect(res._status()).toBe(200);
			expect(res._headers.get("content-type")).toContain("application/json");
			const payload = JSON.parse(res._body());
			expect(payload.ok).toBe(false);
			expect(payload.stage).toBe("error");
			expect(payload.code).toBe(route.internalCode);
			expect(payload.error).toContain("boom");
		});
	});
}
