import type { VercelRequest, VercelResponse } from "@vercel/node";
import {
	minimalFallbackSvg,
	renderFallbackSvg,
} from "../lib/canonical/fallback-card.js";
import { getDebugFlag, newDiag, sendDebugJson } from "../lib/debug.js";
import { rejectLockedEmbed } from "../lib/embed-lock.js";
import { authorizeEmbedRefresh } from "../lib/embed-refresh.js";
import { handleRouteError, validationFailure } from "../lib/errors.js";
import {
	importByPath,
	invokePossibleRequestHandler,
	pickHandlerFromModule,
	resolveCompiledHandler,
} from "../lib/loader/index.js";
import { getUsername, safeUrl } from "../lib/params.js";
import {
	getCachedRender,
	markCacheStatus,
	RenderDeadlineError,
	type RenderOutcome,
	remainingRenderBudget,
	renderCacheKey,
	renderWithFallback,
	STALE_SERVE_SECONDS,
	setCachedRender,
	shouldRefreshRender,
	ttlForOutcome,
	withDeadline,
} from "../lib/render-cache.js";
import { rasterizeStreakSvg } from "../streak/src/rasterize.js";
import {
	getCacheAdapterForService,
	resolveCachePolicy,
	sendFallbackSvg,
	sendShortSvg,
	sendSuccessSvg,
	setCacheHeaders,
	setEtagAndAlwaysSend200,
	setShortCacheHeaders,
} from "./_utils.js";

// Load the canonical streak/dist bundle at runtime. Vercel includes it
// explicitly because this dynamic import is not traced.
type StreakRenderer = (
	user: string,
	params: Record<string, string>,
) => Promise<{
	status?: number;
	body: string | Buffer;
	contentType: string;
	fallbackRenderer?: string;
}>;
let _renderForUser: StreakRenderer | undefined;

async function loadStreakRenderer(): Promise<StreakRenderer> {
	if (_renderForUser) return _renderForUser;
	try {
		const compiled = resolveCompiledHandler(
			import.meta.url,
			"..",
			"streak",
			"dist",
			"index.js",
		);
		// If a compiled API handler exists, prefer that path for production builds.
		try {
			if (compiled) {
				const mod = (await importByPath(compiled)) as any;
				try {
					if (process.env.STREAK_DEBUG === "1") {
						console.debug(
							"streak: imported compiled keys ->",
							Object.keys(mod),
						);
					}
				} catch {}
				const picked = pickHandlerFromModule(mod, [
					"default",
					"request",
					"handler",
				]);
				if (picked && typeof picked.fn === "function") {
					// Build a renderer wrapper that invokes compiled handler and returns normalized result
					_renderForUser = async (
						user: string,
						params: Record<string, string> = {},
					) => {
						const proto = "https";
						const host = "localhost";
						const url = new URL(
							`/api/streak?user=${encodeURIComponent(user)}`,
							`${proto}://${host}`,
						);
						for (const k of Object.keys(params || {}))
							url.searchParams.set(k, String((params as any)[k]));
						const headers = new Headers();
						const webReq = new Request(url.toString(), {
							method: "GET",
							headers,
						});
						const result = await invokePossibleRequestHandler(
							picked.fn as (...args: unknown[]) => unknown,
							webReq,
						);
						if (result && typeof (result as any).text === "function") {
							const webRes = result as Response;
							const contentType =
								webRes.headers.get("content-type") || "image/svg+xml";
							return {
								status: webRes.status || 200,
								body:
									contentType === "image/png"
										? Buffer.from(await webRes.arrayBuffer())
										: await webRes.text(),
								contentType,
							};
						}
						// If handler returned something else, normalize
						return {
							status: 200,
							body: String(result ?? ""),
							contentType: "image/svg+xml",
						};
					};
					try {
						(globalThis as any).__STREAK_RENDERER_SPEC = compiled;
					} catch {}
					return _renderForUser;
				}
			}
		} catch (e) {
			try {
				if (process.env.STREAK_DEBUG === "1") {
					console.debug("streak: compiled handler probe failed", String(e));
				}
			} catch {}
		}
		if (compiled) {
			const mod = (await importByPath(compiled)) as any;
			try {
				if (process.env.STREAK_DEBUG === "1") {
					console.debug("streak: imported module keys ->", Object.keys(mod));
				}
			} catch {}
			// prefer named export renderForUser, then default function, then render
			let fn: any =
				mod.renderForUser ??
				(typeof mod.default === "function" ? mod.default : undefined) ??
				mod.render ??
				mod.handler;
			if (!fn && mod && typeof mod === "object") {
				// some builds export nested default
				if (mod.default && typeof mod.default.renderForUser === "function")
					fn = mod.default.renderForUser;
			}
			if (typeof fn === "function") {
				_renderForUser = async (
					user: string,
					params: Record<string, string> = {},
				) => {
					// The dynamically loaded shard is outside Vercel's dependency
					// trace. Supply the PNG converter from within the route trace.
					const candidate = await (params.type === "png"
						? fn(user, params, rasterizeStreakSvg)
						: fn(user, params));
					// normalize to {status, body, contentType}
					if (candidate && typeof candidate === "object")
						return candidate as any;
					return {
						status: 200,
						body: String(candidate ?? ""),
						contentType: "image/svg+xml",
					};
				};
				try {
					(globalThis as any).__STREAK_RENDERER_SPEC = compiled;
				} catch {}
				return _renderForUser;
			}
		}
		// If we reach here without setting _renderForUser, throw so the catch
		// path runs and provides fallback renderers.
		throw new Error("streak renderer not available");
	} catch (e) {
		// If the centralized loader fails, log the diagnostic and attempt a
		// lightweight fallback using the loader's `renderFallbackSvg` helper.
		// This ensures the API returns a valid SVG for embeds instead of
		// propagating an import error that results in a 500 response.
		try {
			console.warn(
				"streak: centralized loader failed",
				e instanceof Error ? e.message : String(e),
			);
		} catch {}

		_renderForUser = async (user: string) => {
			const { svg, renderer } = await renderStreakFallback(user);
			return {
				body: svg,
				contentType: "image/svg+xml",
				fallbackRenderer: renderer,
			};
		};
		return _renderForUser;
	}
}

async function renderStreakFallback(user: string) {
	try {
		return { svg: await renderFallbackSvg(user), renderer: "fallback" };
	} catch (error) {
		console.warn("streak: fallback render failed", error);
		return {
			svg: minimalFallbackSvg(user),
			renderer: "minimal-inline-fallback",
		};
	}
}

type StreakRenderResult =
	| { kind: "svg"; svg: string }
	| { kind: "degraded"; svg: string; renderer?: string }
	| {
			kind: "alternate";
			contentType: "image/png" | "application/json";
			body: string | Buffer;
			status: number;
	  };

class UncacheableStreakResult extends Error {
	constructor(readonly result: Exclude<StreakRenderResult, { kind: "svg" }>) {
		super("streak renderer did not produce a cacheable SVG");
	}
}

async function produceStreak(
	url: URL,
	user: string,
): Promise<StreakRenderResult> {
	const renderer = await loadStreakRenderer();
	const out = await renderer(user, Object.fromEntries(url.searchParams));
	const { body, contentType, status = 200 } = out;
	if (contentType === "image/png" || contentType === "application/json") {
		return { kind: "alternate", contentType, body, status };
	}
	if (typeof body !== "string" || !body) {
		throw new Error("streak renderer returned an empty SVG");
	}
	if (out.fallbackRenderer) {
		return { kind: "degraded", svg: body, renderer: out.fallbackRenderer };
	}
	if (
		contentType === "image/svg+xml" &&
		/Expected\s+NAME|Expected\s+\w+,\s+actual/i.test(body)
	) {
		console.warn("streak: renderer produced error SVG, attempting fallback");
		return { kind: "degraded", ...(await renderStreakFallback(user)) };
	}
	return status >= 400
		? { kind: "degraded", svg: body }
		: { kind: "svg", svg: body };
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
	const diag = newDiag("streak");
	try {
		const t0 = Date.now();
		const url = safeUrl(req, "/api/streak");
		if (rejectLockedEmbed(req, res, url, "/api/streak")) return;
		const maintenance = authorizeEmbedRefresh(req, res, url, "/api/streak");
		const debug = getDebugFlag(url);
		const user = getUsername(url, ["username", "user"]);
		if (!user) {
			return validationFailure(req, res, {
				debug,
				diag,
				message: "Missing or invalid ?user= or ?username=...",
				username:
					url.searchParams.get("user") ?? url.searchParams.get("username"),
			});
		}
		diag.params = {
			username: user,
			theme: url.searchParams.get("theme") ?? "default",
		};

		const { freshSeconds, responseSeconds: cacheSeconds } = resolveCachePolicy(
			url,
			["STREAK_CACHE_SECONDS", "CACHE_SECONDS"],
			86400,
		);
		const force = url.searchParams.get("force_refresh");
		const forceRefresh = force === "1" || force === "true";
		const renderUrl = new URL(url);
		for (const key of [...renderUrl.searchParams.keys()]) {
			if (
				key.startsWith("_") ||
				["debug", "cache", "force_refresh"].includes(key)
			) {
				renderUrl.searchParams.delete(key);
			}
		}
		const cacheKey = renderCacheKey(renderUrl);
		diag.cache = { key: cacheKey, ttlSeconds: cacheSeconds };

		// Fresh cached render: answer without touching GitHub at all.
		const cached = await getCachedRender("streak", cacheKey);
		const refresh =
			forceRefresh ||
			(cached
				? shouldRefreshRender(url, cached)
				: url.searchParams.get("_refresh") === "1");
		const sendRendered = (outcome: RenderOutcome) => {
			const serveSeconds = ttlForOutcome(outcome, cacheSeconds);
			diag.timing = { totalMs: Date.now() - t0 };
			diag.cache = {
				...diag.cache,
				status: outcome.status,
				ageMs: outcome.ageMs,
				deadlineExceeded: outcome.deadlineExceeded,
			};
			if (debug) {
				return sendDebugJson(res, {
					...diag,
					ok: true,
					stage: "done",
					render: { bytes: outcome.svg.length, cacheSeconds: serveSeconds },
				});
			}
			markCacheStatus(res, outcome.status);
			return sendSuccessSvg(res, outcome.svg, serveSeconds);
		};

		const localKey = `streak:local:${cacheKey}`;
		const cacheLocal = getCacheAdapterForService("streak");
		const freshHit = cached && !refresh && Date.now() < cached.freshUntilMs;
		const local = freshHit ? null : await cacheLocal.get(localKey);
		const fallbackSvg =
			typeof local === "string" && /<svg(?:\s|>)/.test(local) ? local : null;
		const sendLocalFallback = (
			svg: string,
			seconds: number,
			deadlineExceeded = false,
		) =>
			debug
				? sendDebugJson(res, {
						...diag,
						ok: true,
						stage: "done",
						timing: { totalMs: Date.now() - t0 },
						cache: { ...diag.cache, status: "fallback", deadlineExceeded },
					})
				: sendFallbackSvg(res, svg, seconds);
		if (!refresh && fallbackSvg && !cached) {
			return sendLocalFallback(fallbackSvg, cacheSeconds);
		}
		if (refresh) renderUrl.searchParams.set("_refresh", "1");
		if (forceRefresh) renderUrl.searchParams.set("force_refresh", "1");

		const deadlineMs = remainingRenderBudget(
			t0,
			!maintenance && Boolean(cached || fallbackSvg),
		);
		const storeFallback = (svg: string) =>
			cacheLocal.set(localKey, svg, Math.max(freshSeconds, 259200));
		const type = renderUrl.searchParams.getAll("type").at(-1);
		let result: StreakRenderResult | undefined;
		let failure: unknown;
		try {
			if (freshHit || (type !== "png" && type !== "json")) {
				const outcome = await renderWithFallback({
					service: "streak",
					cacheKey,
					cached,
					freshSeconds,
					deadlineMs,
					refresh,
					maintenance,
					fullRefresh: forceRefresh,
					storeFallback,
					produce: async () => {
						const produced = await produceStreak(renderUrl, user);
						if (produced.kind !== "svg")
							throw new UncacheableStreakResult(produced);
						return produced.svg;
					},
				});
				return sendRendered(outcome);
			}
			// Alternate formats can return a PNG or JSON response even when a
			// prior SVG fallback for the same URL is cached.
			const deadline = withDeadline(produceStreak(renderUrl, user), deadlineMs);
			try {
				result = await deadline.settled;
			} finally {
				deadline.dispose();
			}
		} catch (error) {
			if (error instanceof UncacheableStreakResult) result = error.result;
			else failure = error;
		}
		diag.timing = { totalMs: Date.now() - t0 };
		const deadlineExceeded = failure instanceof RenderDeadlineError;

		if ((!result || result.kind === "degraded") && cached) {
			return sendRendered({
				svg: cached.svg,
				status: "stale",
				ageMs: Date.now() - cached.storedAtMs,
				deadlineExceeded,
				headers: {},
			});
		}
		if ((!result || result.kind === "degraded") && fallbackSvg) {
			return sendLocalFallback(
				fallbackSvg,
				STALE_SERVE_SECONDS,
				deadlineExceeded,
			);
		}

		if (result?.kind === "svg") {
			await Promise.all([
				storeFallback(result.svg),
				setCachedRender("streak", cacheKey, result.svg, freshSeconds),
			]);
			return sendRendered({
				svg: result.svg,
				status: "miss",
				ageMs: 0,
				deadlineExceeded: false,
				headers: {},
			});
		}
		diag.cache = {
			...(diag.cache as Record<string, unknown>),
			status: "fallback",
		};

		if (!result) {
			return handleRouteError(req, res, failure, {
				service: "streak",
				code: "STREAK_INTERNAL",
				debug,
				diag,
				username: user,
			});
		}

		if (debug) {
			return sendDebugJson(res, {
				...diag,
				ok: false,
				stage: "error",
				code: "STREAK_INTERNAL",
			});
		}

		if (result.kind === "degraded") {
			if (result.renderer) res.setHeader("X-Streak-Renderer", result.renderer);
			return sendShortSvg(res, result.svg);
		}
		res.setHeader("Content-Type", result.contentType);
		setEtagAndAlwaysSend200(res, String(result.body));
		if (result.status >= 400) setShortCacheHeaders(res);
		else setCacheHeaders(res, cacheSeconds);
		res.status(result.status);
		return res.send(result.body);
	} catch (err) {
		return handleRouteError(req, res, err, {
			service: "streak",
			code: "STREAK_INTERNAL",
			debug: getDebugFlag(safeUrl(req, "/api/streak")),
			diag,
		});
	}
}
