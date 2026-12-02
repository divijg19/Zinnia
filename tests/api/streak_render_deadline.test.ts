import type { VercelRequest, VercelResponse } from "@vercel/node";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { headerValue, makeReq, makeRes } from "../_testShim";

// The streak route loads its renderer through the shared loader, so the
// loader is the seam: the compiled handler never has to exist for these
// tests. The renderer below never settles, which is exactly the case the
// render deadline exists for.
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

const STALE_SVG =
	'<svg xmlns="http://www.w3.org/2000/svg" width="495" height="195"><title>previous render</title></svg>';

/** A renderer that never answers. */
function hangingRenderer() {
	return {
		renderForUser: vi.fn(() => new Promise<never>(() => {})),
	};
}

async function callRoute(user: string, query = "") {
	const { default: handler } = await import("../../api/streak.js");
	const res = makeRes();
	const started = Date.now();
	await handler(
		makeReq(`/api/streak?user=${user}${query}`) as unknown as VercelRequest,
		res as unknown as VercelResponse,
	);
	return { res, elapsed: Date.now() - started };
}

describe("api/streak render deadline", () => {
	beforeEach(() => {
		vi.resetModules();
		loaderMocks.resolveCompiledHandler.mockReset();
		loaderMocks.importByPath.mockReset();
		delete process.env.UPSTASH_REST_URL;
		delete process.env.UPSTASH_REST_TOKEN;
		delete process.env.UPSTASH_KV_REST_API_URL;
		delete process.env.UPSTASH_KV_REST_API_TOKEN;
		process.env.VERCEL_ENV = "production";
		// The render cache is off across the suite; these cases need it on.
		process.env.RENDER_CACHE = "1";
		process.env.RENDER_DEADLINE_MS = "50";
		process.env.RENDER_CEILING_MS = "50";
	});

	it("shares an in-flight cold SVG render across equivalent URLs", async () => {
		vi.stubEnv("RENDER_CEILING_MS", "1000");
		try {
			const started = Promise.withResolvers<void>();
			const rendered = Promise.withResolvers<{
				body: string;
				contentType: string;
			}>();
			const renderForUser = vi.fn(() => {
				started.resolve();
				return rendered.promise;
			});
			loaderMocks.resolveCompiledHandler.mockReturnValue(
				"/fake/streak/dist/index.js",
			);
			loaderMocks.importByPath.mockResolvedValue({ renderForUser });
			const first = callRoute("coalesced");
			await started.promise;
			const { default: handler } = await import("../../api/streak.js");
			const second = makeRes();
			const joined = handler(
				makeReq(
					"/api/streak?username=coalesced&_cb=probe",
				) as unknown as VercelRequest,
				second as unknown as VercelResponse,
			);
			await new Promise<void>((resolve) => setImmediate(resolve));
			rendered.resolve({ body: STALE_SVG, contentType: "image/svg+xml" });
			expect((await first).res.send).toHaveBeenCalledWith(STALE_SVG);
			await joined;
			expect(second.send).toHaveBeenCalledWith(STALE_SVG);
			expect(headerValue(second, "X-Cache-Status")).toBe("miss");
			expect(renderForUser).toHaveBeenCalledOnce();
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it.each([200, 500])(
		"queues one full refresh behind an ordinary render (full status %s)",
		async (status) => {
			vi.stubEnv("RENDER_CEILING_MS", "1000");
			try {
				const ordinaryStarted = Promise.withResolvers<void>();
				const ordinary = Promise.withResolvers<{
					body: string;
					contentType: string;
				}>();
				const full = {
					body: "<svg>full refresh</svg>",
					contentType: "image/svg+xml",
					status,
				};
				const expected = status === 200 ? full.body : STALE_SVG;
				const renderForUser = vi.fn((_user, params) => {
					if (params.force_refresh === "1") return Promise.resolve(full);
					ordinaryStarted.resolve();
					return ordinary.promise;
				});
				loaderMocks.resolveCompiledHandler.mockReturnValue(
					"/fake/streak/dist/index.js",
				);
				loaderMocks.importByPath.mockResolvedValue({ renderForUser });
				const first = callRoute("force-overlap");
				await ordinaryStarted.promise;
				const forced = [
					callRoute("force-overlap", "&force_refresh=1"),
					callRoute("force-overlap", "&force_refresh=true"),
				];
				await new Promise<void>((resolve) => setImmediate(resolve));
				expect(renderForUser).toHaveBeenCalledOnce();
				ordinary.resolve({ body: STALE_SVG, contentType: "image/svg+xml" });
				expect((await first).res.send).toHaveBeenCalledWith(STALE_SVG);
				for (const { res } of await Promise.all(forced)) {
					expect(res.send).toHaveBeenCalledWith(expected);
					expect(headerValue(res, "X-Cache-Status")).toBe(
						status === 200 ? "miss" : "stale",
					);
				}
				expect(renderForUser).toHaveBeenCalledTimes(2);
				expect(
					(await callRoute("force-overlap")).res.send,
				).toHaveBeenCalledWith(expected);
			} finally {
				vi.unstubAllEnvs();
			}
		},
	);

	it("serves the previous render when the renderer overruns its budget", async () => {
		const user = "deadline-stale-user";
		loaderMocks.resolveCompiledHandler.mockReturnValue(
			"/fake/streak/dist/index.js",
		);
		loaderMocks.importByPath.mockResolvedValue(hangingRenderer());

		const rc = await import("../../lib/render-cache.js");
		// A stale entry: the route has to render, and the previous render is
		// what it should fall back to.
		await rc.setCachedRender(
			"streak",
			rc.renderCacheKey(new URL(`http://localhost/api/streak?user=${user}`)),
			STALE_SVG,
			0,
		);

		const { res, elapsed } = await callRoute(user);

		// The route waited for its budget and then bailed out, instead of
		// waiting for a renderer that never answers.
		expect(elapsed).toBeGreaterThanOrEqual(40);
		expect(elapsed).toBeLessThan(2000);
		expect(res.send).toHaveBeenCalledWith(STALE_SVG);
		expect(headerValue(res, "X-Cache-Status")).toBe("stale");
	});

	it("keeps ordinary visits fast but refreshes an older fresh entry on request", async () => {
		const user = "refresh-old-user";
		const renderer = hangingRenderer();
		loaderMocks.resolveCompiledHandler.mockReturnValue(
			"/fake/streak/dist/index.js",
		);
		loaderMocks.importByPath.mockResolvedValue(renderer);
		const rc = await import("../../lib/render-cache.js");
		const key = rc.renderCacheKey(
			new URL(`http://localhost/api/streak?user=${user}`),
		);
		await rc.setCachedRender("streak", key, STALE_SVG, 86400);
		const cached = await rc.getCachedRender("streak", key);
		if (!cached) throw new Error("render was not cached");
		cached.storedAtMs -= 6 * 60 * 60 * 1000;

		const normal = await callRoute(user);
		expect(headerValue(normal.res, "X-Cache-Status")).toBe("hit");
		expect(renderer.renderForUser).not.toHaveBeenCalled();

		const refreshed = await callRoute(user, "&_refresh=1");
		expect(headerValue(refreshed.res, "X-Cache-Status")).toBe("stale");
		expect(refreshed.res.send).toHaveBeenCalledWith(STALE_SVG);
		expect(renderer.renderForUser).toHaveBeenCalledTimes(1);
	});

	it("keeps override TTLs out of storage and caps streak hits at remaining freshness", async () => {
		const now = vi.spyOn(Date, "now").mockReturnValue(10_000);
		vi.stubEnv("STREAK_CACHE_SECONDS", "300");
		try {
			loaderMocks.resolveCompiledHandler.mockReturnValue(
				"/fake/streak/dist/index.js",
			);
			const renderForUser = vi.fn(async () => ({
				body: STALE_SVG,
				contentType: "image/svg+xml",
			}));
			loaderMocks.importByPath.mockResolvedValue({ renderForUser });
			const user = "streak-ttl-user";
			const fresh = await callRoute(user, "&cache=10");
			expect(headerValue(fresh.res, "cache-control")).toContain(
				"max-age=10, s-maxage=10",
			);
			now.mockReturnValue(290_500);
			const hit = await callRoute(user, "&cache=900");
			expect(headerValue(hit.res, "x-cache-status")).toBe("hit");
			expect(headerValue(hit.res, "cache-control")).toContain(
				"max-age=19, s-maxage=19",
			);
			expect(renderForUser).toHaveBeenCalledTimes(1);
		} finally {
			now.mockRestore();
			vi.unstubAllEnvs();
		}
	});

	it("answers with a renderable error card when nothing was rendered before", async () => {
		const user = "deadline-nocache-user";
		loaderMocks.resolveCompiledHandler.mockReturnValue(
			"/fake/streak/dist/index.js",
		);
		loaderMocks.importByPath.mockResolvedValue(hangingRenderer());

		const { res, elapsed } = await callRoute(user);

		expect(elapsed).toBeLessThan(2000);
		expect(res.status).toHaveBeenCalledWith(200);
		const body = String(res.send.mock.calls[0]?.[0] ?? "");
		expect(body).toContain("<svg");
		// An empty body is a broken embed: the card must render something.
		expect(body).not.toBe("");
	});

	it("reports the overrun in the debug diagnostics", async () => {
		const user = "deadline-debug-user";
		loaderMocks.resolveCompiledHandler.mockReturnValue(
			"/fake/streak/dist/index.js",
		);
		loaderMocks.importByPath.mockResolvedValue(hangingRenderer());

		const { default: handler } = await import("../../api/streak.js");
		const res = makeRes();
		await handler(
			makeReq(`/api/streak?user=${user}&debug=1`) as unknown as VercelRequest,
			res as unknown as VercelResponse,
		);

		const payload = JSON.parse(String(res.send.mock.calls[0]?.[0] ?? "{}"));
		expect(payload.ok).toBe(false);
		expect(payload.code).toBe("STREAK_INTERNAL");
	});
});
