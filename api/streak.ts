import type { VercelRequest, VercelResponse } from "@vercel/node";
import { getDebugFlag, newDiag, sendDebugJson } from "../lib/debug.js";
import {
	handleRouteError,
	sendErrorSvg,
	validationFailure,
} from "../lib/errors.js";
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
	remainingRenderBudget,
	renderCacheKey,
	STALE_SERVE_SECONDS,
	setCachedRender,
	shouldRefreshRender,
	ttlForCacheHit,
	withDeadline,
} from "../lib/render-cache.js";

// renderer will be loaded from an API-local build folder at runtime; fall back to
// package src/dist during development. We dynamically import to avoid static
// resolution failures in serverless bundles.
type StreakRenderer = (
	user: string,
	params: Record<string, string>,
) => Promise<{ status?: number; body: string | Buffer; contentType: string }>;
let _renderForUser: StreakRenderer | undefined;

async function loadStreakRenderer(): Promise<StreakRenderer> {
	if (_renderForUser) return _renderForUser;
	try {
		// If a compiled API handler exists, prefer that path for production builds.
		try {
			const compiled =
				resolveCompiledHandler(
					import.meta.url,
					"..",
					"streak",
					"dist",
					"index.js",
				) ||
				resolveCompiledHandler(
					import.meta.url,
					"..",
					"api",
					"_build",
					"streak",
					"index.js",
				);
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
							const body = await webRes.text();
							return {
								status: webRes.status || 200,
								body: String(body),
								contentType:
									webRes.headers.get("content-type") || "image/svg+xml",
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
		// Prefer compiled renderer in streak/dist or api/_build/streak
		const found =
			resolveCompiledHandler(
				import.meta.url,
				"..",
				"streak",
				"dist",
				"index.js",
			) ||
			resolveCompiledHandler(
				import.meta.url,
				"..",
				"api",
				"_build",
				"streak",
				"index.js",
			);
		if (found) {
			const mod = (await importByPath(found)) as any;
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
					const candidate = await fn(user, params);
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
					(globalThis as any).__STREAK_RENDERER_SPEC = found;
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

		try {
			const { renderFallbackSvg } = await import(
				"../lib/canonical/fallback-card.js"
			);
			_renderForUser = async (user: string) => {
				const svg = await renderFallbackSvg(user);
				return { status: 200, body: svg, contentType: "image/svg+xml" };
			};
			return _renderForUser;
		} catch (e2) {
			try {
				console.warn("streak: fallback renderer unavailable", e2);
			} catch {}
		}

		// If all recovery attempts fail, provide a minimal deterministic SVG
		// renderer as a last-resort so embeds remain functional in dev/CI.
		try {
			console.warn("streak: using minimal inline fallback renderer");
		} catch {}
		_renderForUser = async (user: string) => {
			const escaped = String(user).replace(/[&<>"'`]/g, (s) => {
				switch (s) {
					case "&":
						return "&amp;";
					case "<":
						return "&lt;";
					case ">":
						return "&gt;";
					case '"':
						return "&quot;";
					case "'":
						return "&#39;";
					default:
						return s;
				}
			});
			const svg = `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="600" height="60" viewBox="0 0 600 60" role="img" aria-label="Streak for ${escaped}"><title>Streak for ${escaped}</title><rect width="100%" height="100%" fill="#0f172a"/><text x="50%" y="50%" dominant-baseline="middle" text-anchor="middle" fill="#ffffff" font-family="Segoe UI, Ubuntu, Sans-Serif" font-size="14">Streak for ${escaped}</text></svg>`;
			return { status: 200, body: svg, contentType: "image/svg+xml" };
		};
		return _renderForUser;
	}
}

import {
	getCacheAdapterForService,
	resolveCachePolicy,
	sendFallbackSvg,
	sendShortSvg,
	sendSuccessSvg,
	setCacheHeaders,
	setEtagAndAlwaysSend200,
	setShortCacheHeaders,
	setSvgHeaders,
} from "./_utils.js";

/**
 * Produce a streak response into `res`, which may be a recorder rather than the
 * live response. The caller decides whether to serve the result, cache it, or
 * replace it with the last known good render.
 */
async function produceStreak(
	req: VercelRequest,
	res: VercelResponse,
	url: URL,
	user: string,
	cacheSeconds: number,
	writeLocal: (svg: string) => Promise<void>,
): Promise<unknown> {
	try {
		const paramsObj = Object.fromEntries(url.searchParams);
		const renderer = await loadStreakRenderer();

		// Ensure outgoing GraphQL POST bodies do not include internal keys
		// (e.g. __patKey) that can cause GitHub's parser to error. We wrap
		// global fetch once to sanitize request bodies targeting the
		// GitHub GraphQL endpoint.
		try {
			const g = globalThis as any;
			if (!g.__zinnia_fetch_sanitized && typeof g.fetch === "function") {
				const origFetch = g.fetch.bind(g);
				g.fetch = async (input: any, init?: any) => {
					try {
						let url = input;
						if (
							typeof input === "object" &&
							input &&
							typeof input.url === "string"
						) {
							url = input.url;
						}
						const urlStr = String(url);
						const isGraphql = urlStr.includes("api.github.com/graphql");
						if (
							isGraphql &&
							init &&
							(init.method || "GET").toString().toUpperCase() === "POST" &&
							init.body
						) {
							try {
								let bodyStr = init.body;
								if (typeof bodyStr !== "string") {
									if (bodyStr instanceof Uint8Array)
										bodyStr = new TextDecoder().decode(bodyStr);
									else bodyStr = JSON.stringify(bodyStr);
								}
								const parsed = JSON.parse(bodyStr);
								if (parsed?.variables && typeof parsed.variables === "object") {
									let changed = false;
									for (const k of Object.keys(parsed.variables)) {
										if (k.startsWith("__")) {
											delete parsed.variables[k];
											changed = true;
										}
									}
									if (changed) {
										init = { ...(init || {}), body: JSON.stringify(parsed) };
									}
								}
							} catch {
								/* ignore parse errors and leave body as-is */
							}
						}
						return origFetch(input, init);
					} catch (_e) {
						return origFetch(input, init);
					}
				};
				g.__zinnia_fetch_sanitized = true;
			}
		} catch {
			/* defensive: don't let sanitizer break the handler */
		}
		if (typeof renderer !== "function") {
			throw new Error("streak renderer not available");
		}
		// The compiled renderer takes `(username, params)`. The loader
		// normalizes the module shapes around it, so the call has one form.
		// A renderer that answers with a parser error is caught by the
		// defensive check below, which falls back to the canonical card.
		const out = await renderer(
			user as string,
			paramsObj as Record<string, string>,
		);

		// Defensive: some renderer bundles may embed textual error SVGs
		// when an internal parser fails (example: "Expected NAME...").
		// Detect those cases and try the canonical fallback renderer so
		// consumers receive a clean, deterministic SVG instead of an
		// error annotation.
		try {
			const bodyStr = typeof out.body === "string" ? out.body : "";
			if (
				out.contentType === "image/svg+xml" &&
				bodyStr &&
				/Expected\s+NAME|Expected\s+\w+,\s+actual/i.test(bodyStr)
			) {
				try {
					console.warn(
						"streak: renderer produced error SVG, attempting fallback",
					);
				} catch {}
				try {
					const lb = await import("../lib/canonical/fallback-card.js");
					if (lb && typeof lb.renderFallbackSvg === "function") {
						const svg = await lb.renderFallbackSvg(user as string);
						try {
							res.setHeader("X-Streak-Renderer", "fallback");
						} catch {}
						return sendShortSvg(res, svg, 60);
					}
				} catch (e) {
					try {
						console.warn("streak: fallback render failed", String(e));
					} catch {}
				}

				// final-resort minimal inline SVG
				const escaped = String(user).replace(/[&<>"']/g, (s) => {
					switch (s) {
						case "&":
							return "&amp;";
						case "<":
							return "&lt;";
						case ">":
							return "&gt;";
						case '"':
							return "&quot;";
						case "'":
							return "&#39;";
						default:
							return s;
					}
				});
				const svg = `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="600" height="60" viewBox="0 0 600 60" role="img" aria-label="Streak for ${escaped}"><title>Streak for ${escaped}</title><rect width="100%" height="100%" fill="#0f172a"/><text x="50%" y="50%" dominant-baseline="middle" text-anchor="middle" fill="#ffffff" font-family="Segoe UI, Ubuntu, Sans-Serif" font-size="14">Streak for ${escaped}</text></svg>`;
				try {
					res.setHeader("X-Streak-Renderer", "minimal-inline-fallback");
				} catch {}
				return sendShortSvg(res, svg, 60);
			}
		} catch {
			// ignore detection errors and continue to normal flow
		}
		if (out.status) res.status(out.status);

		// Renderer error payloads must never be persisted or sent with
		// long cache TTLs: a transient GitHub failure would otherwise
		// become sticky for days (cache entry + CDN/browser caching).
		const outIsError = typeof out.status === "number" && out.status >= 400;
		const applyResponseCacheHeaders = () => {
			if (outIsError) setShortCacheHeaders(res, 60);
			else setCacheHeaders(res, cacheSeconds);
		};

		if (
			!outIsError &&
			out.contentType === "image/svg+xml" &&
			typeof out.body === "string" &&
			out.body
		) {
			await writeLocal(out.body);
		}

		try {
			// Always 200 + full body with ETag set (never 304-empty).
			setEtagAndAlwaysSend200(res, String(out.body));
		} catch {}

		try {
			if (typeof out.contentType === "string" && out.contentType) {
				res.setHeader("Content-Type", out.contentType);
			}
		} catch (err) {
			try {
				if (process.env.STREAK_DEBUG === "1") {
					console.debug(
						"api/streak: invalid contentType from renderer",
						String(err),
					);
				}
			} catch {}
		}
		if (out.contentType === "image/png") {
			applyResponseCacheHeaders();
			return res.send(out.body as Buffer);
		}
		if (out.contentType === "application/json") {
			applyResponseCacheHeaders();
			return res.send(out.body as string);
		}
		setSvgHeaders(res);
		applyResponseCacheHeaders();
		res.status(200);
		return res.send(out.body as string);
	} catch (e) {
		console.error("streak: local renderer error", e);
		return sendErrorSvg(
			req,
			res,
			"Streak local renderer failed",
			"STREAK_INTERNAL",
		);
	}
}

/**
 * Serve `/api/streak`.
 *
 * Wraps the render flow (see {@link produceStreak}) with the shared render
 * cache and `?debug=1` diagnostics. The flow writes into a recorder, so this
 * wrapper can tell a real card apart from an error card and, in the latter
 * case, serve the previous render instead.
 */
export default async function handler(req: VercelRequest, res: VercelResponse) {
	const diag = newDiag("streak");
	try {
		const t0 = Date.now();
		const url = safeUrl(req, "/api/streak");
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
		if (cached && !refresh && Date.now() < cached.freshUntilMs) {
			const serveSeconds = ttlForCacheHit(cached, cacheSeconds);
			diag.timing = { totalMs: Date.now() - t0 };
			diag.cache = {
				...(diag.cache as Record<string, unknown>),
				status: "hit",
				ageMs: Date.now() - cached.storedAtMs,
			};
			if (debug) {
				return sendDebugJson(res, {
					...diag,
					ok: true,
					stage: "done",
					render: { bytes: cached.svg.length, cacheSeconds: serveSeconds },
				});
			}
			markCacheStatus(res, "hit");
			return sendSuccessSvg(res, cached.svg, serveSeconds);
		}

		const localKey = `streak:local:${user}:${JSON.stringify(Object.fromEntries(renderUrl.searchParams))}`;
		const cacheLocal = getCacheAdapterForService("streak");
		const local = await cacheLocal.get(localKey);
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

		const recorder = createRecorder();
		let acceptLocalWrite = true;
		// Bound the render like every other card route. This flow can scrape
		// every contribution year, each request with its own timeout, so an
		// unbounded render can run past the point where an embedder stops
		// waiting for the response.
		const deadline = withDeadline(
			produceStreak(
				req,
				recorder.res,
				renderUrl,
				user,
				cacheSeconds,
				async (svg) => {
					if (acceptLocalWrite) {
						await cacheLocal.set(localKey, svg, Math.max(freshSeconds, 259200));
					}
				},
			),
			// The budget bounds the whole response, so the time already spent
			// - the render cache lookup - counts against it.
			remainingRenderBudget(t0, Boolean(cached || fallbackSvg)),
		);
		let produced = false;
		try {
			await deadline.settled;
			produced = true;
		} catch {
			acceptLocalWrite = false;
			// The producer failed or the deadline fired. Either way the previous
			// render is worth more than waiting, and the branches below serve it
			// when there is one.
		} finally {
			deadline.dispose();
		}
		const captured = recorder.captured();
		diag.timing = { totalMs: Date.now() - t0 };

		// A non-SVG payload (the PNG/JSON compatibility branches) is not an
		// embeddable card, so it is never cached as one.
		const contentType = headerOf(captured, "content-type");
		const isSvg = !contentType || contentType.includes("svg");
		const bodyText = typeof captured.body === "string" ? captured.body : "";
		const isErrorPayload =
			!produced ||
			headerOf(captured, "x-cache-status") === "transient" ||
			(isSvg && !bodyText);

		// A fresh error card is precisely when the previous render is worth more
		// than the new one: keep the card visible and let upstream recover.
		if (isSvg && isErrorPayload && cached) {
			diag.cache = {
				...(diag.cache as Record<string, unknown>),
				status: "stale",
				ageMs: Date.now() - cached.storedAtMs,
				deadlineExceeded: !produced,
			};
			if (debug) {
				return sendDebugJson(res, {
					...diag,
					ok: true,
					stage: "done",
					render: {
						bytes: cached.svg.length,
						cacheSeconds: STALE_SERVE_SECONDS,
					},
				});
			}
			markCacheStatus(res, "stale");
			return sendSuccessSvg(res, cached.svg, STALE_SERVE_SECONDS);
		}
		if (isSvg && isErrorPayload && fallbackSvg) {
			return sendLocalFallback(fallbackSvg, STALE_SERVE_SECONDS, !produced);
		}

		const freshCard = isSvg && !isErrorPayload && bodyText !== "";
		if (freshCard) {
			await setCachedRender("streak", cacheKey, bodyText, freshSeconds);
		}
		diag.cache = {
			...(diag.cache as Record<string, unknown>),
			status: freshCard ? "miss" : "fallback",
		};

		// Nothing rendered and no previous render to fall back on: the standard
		// error card, so an embedder still receives a renderable SVG instead of
		// the empty body the recorder would otherwise hold.
		if (!produced || (isSvg && !bodyText)) {
			return handleRouteError(
				req,
				res,
				new Error(
					produced
						? "streak renderer returned an empty SVG"
						: "streak render did not finish inside its budget",
				),
				{
					service: "streak",
					code: "STREAK_INTERNAL",
					debug,
					diag,
					username: user,
				},
			);
		}

		if (debug) {
			return sendDebugJson(res, {
				...diag,
				ok: freshCard,
				stage: freshCard ? "done" : "error",
				...(freshCard
					? {
							render: { bytes: bodyText.length, cacheSeconds },
						}
					: { code: "STREAK_INTERNAL" }),
			});
		}

		// Replay the flow's own headers, status and body so the route keeps
		// honouring the content type the renderer chose.
		for (const [key, value] of captured.headers) {
			try {
				res.setHeader(key, value);
			} catch {}
		}
		// Error and compatibility paths already set their own X-Cache-Status
		// (transient); only a freshly rendered card reports `miss`.
		if (freshCard) markCacheStatus(res, "miss");
		res.status(captured.status);
		return res.send(captured.body as string);
	} catch (err) {
		return handleRouteError(req, res, err, {
			service: "streak",
			code: "STREAK_INTERNAL",
			debug: getDebugFlag(safeUrl(req, "/api/streak")),
			diag,
		});
	}
}

type Captured = {
	status: number;
	headers: [string, string][];
	body: unknown;
};

/**
 * A `VercelResponse`-shaped sink that records instead of writing.
 *
 * Lets the render flow run untouched while the wrapper inspects what
 * it produced - the only way to tell a real card from an error card, and so
 * decide whether to cache it or substitute the previous render.
 */
function createRecorder(): { res: VercelResponse; captured: () => Captured } {
	const headers: [string, string][] = [];
	let status = 200;
	let body: unknown = "";
	const res = {
		setHeader: (key: string, value: unknown) => {
			const lower = String(key).toLowerCase();
			const at = headers.findIndex(([k]) => k.toLowerCase() === lower);
			const entry: [string, string] = [String(key), String(value)];
			if (at >= 0) headers[at] = entry;
			else headers.push(entry);
			return res;
		},
		getHeader: (key: string) =>
			headers.find(([k]) => k.toLowerCase() === String(key).toLowerCase())?.[1],
		status: ((code: number) => {
			status = code;
			return res;
		}) as unknown as (code: number) => unknown,
		send: (payload: unknown) => {
			body = payload;
			return res;
		},
	};
	return {
		res: res as unknown as VercelResponse,
		captured: () => ({ status, headers, body }),
	};
}

/** First recorded header matching `name`, case-insensitively. */
function headerOf(captured: Captured, name: string): string {
	return (
		captured.headers.find(
			([k]) => k.toLowerCase() === name.toLowerCase(),
		)?.[1] ?? ""
	);
}
