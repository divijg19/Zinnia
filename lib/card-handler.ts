import type { VercelRequest, VercelResponse } from "@vercel/node";
import {
	describeCacheOutcome,
	getDebugFlag,
	newDiag,
	sendDebugJson,
} from "./debug.js";
import { rejectLockedEmbed } from "./embed-lock.js";
import { authorizeEmbedRefresh } from "./embed-refresh.js";
import {
	type ErrorCode,
	emptyRenderer,
	handleRouteError,
	sendErrorSvg,
	validationFailure,
} from "./errors.js";
import {
	filterThemeParam,
	getUsername,
	resolveCachePolicy,
	safeUrl,
	sendSuccessSvg,
} from "./params.js";
import {
	getCachedRender,
	markCacheStatus,
	remainingRenderBudget,
	renderCacheKey,
	renderWithFallback,
	STALE_SERVE_SECONDS,
	shouldRefreshRender,
	ttlForCacheHit,
	ttlForOutcome,
} from "./render-cache.js";
import { getRequestPat, hasAnyPatEnv } from "./tokens.js";

/**
 * Service plugs for {@link createCardHandler}. `fetchData` parses the
 * service's fetch params from the URL and returns the fetched model;
 * `renderSvg` parses the service's render options and returns the SVG.
 * Everything else — validation, credential selection, diagnostics, caching,
 * the always-200 contract — is shared.
 */
export type CardServiceConfig = {
	service: string;
	fallbackPath: string;
	rateLimitCode: ErrorCode;
	internalCode: ErrorCode;
	cacheEnvKeys: [string, string];
	cacheFallbackSeconds: number;
	fetchData: (
		username: string,
		url: URL,
		requestToken?: string,
	) => Promise<unknown>;
	/**
	 * Optional pre-render step: parse render-only options, extend `diag`
	 * (e.g. top-langs records the resolved layout), and return a bag passed
	 * through to `renderSvg` so options are parsed exactly once.
	 */
	prepareRender?: (
		url: URL,
		diag: Record<string, unknown>,
	) => Record<string, unknown>;
	renderSvg: (
		data: unknown,
		url: URL,
		prepared?: Record<string, unknown>,
	) => string;
};

/**
 * Build a card route handler from service plugs. The produced handler is
 * behavior-identical to the historical per-route implementations: the same
 * validation order, the same credential precedence, the same debug/diagnostic
 * shape, and the same always-200 + ETag response contract.
 *
 * On top of that it serves the shared render cache, so a card whose TTL has
 * expired is answered from the previous render instead of re-running the fetch,
 * and a fetch that fails or overruns its deadline falls back to that same
 * previous render rather than to an error card.
 */
export function createCardHandler(
	cfg: CardServiceConfig,
): (req: VercelRequest, res: VercelResponse) => Promise<unknown> {
	return async function handler(req: VercelRequest, res: VercelResponse) {
		let debug = false;
		let username: string | undefined;
		let requestToken: string | undefined;
		let diag = newDiag(cfg.service);
		try {
			const url = safeUrl(req, cfg.fallbackPath);
			if (rejectLockedEmbed(req, res, url, cfg.fallbackPath)) return;
			debug = getDebugFlag(url);
			const t0 = Date.now();
			diag = newDiag(cfg.service);
			const maintenance = authorizeEmbedRefresh(
				req,
				res,
				url,
				cfg.fallbackPath,
			);
			username = getUsername(url, ["username", "user"]) ?? undefined;
			if (!username) {
				return validationFailure(req, res, {
					debug,
					diag,
					username: url.searchParams.get("username"),
				});
			}
			filterThemeParam(url);

			// Deployment credentials retain precedence over request headers.
			const deploymentPatConfigured = hasAnyPatEnv();
			if (!deploymentPatConfigured && !maintenance) {
				requestToken = getRequestPat(req.headers);
			}
			const patConfigured = deploymentPatConfigured || Boolean(requestToken);
			diag.params = {
				username,
				theme: url.searchParams.get("theme") ?? "default",
			};
			diag.validation = { username: true, patConfigured };

			const { freshSeconds, responseSeconds: cacheSeconds } =
				resolveCachePolicy(url, cfg.cacheEnvKeys, cfg.cacheFallbackSeconds);
			const cacheKey = renderCacheKey(url);
			diag.cache = { key: cacheKey, ttlSeconds: cacheSeconds };
			const cached = requestToken
				? null
				: await getCachedRender(cfg.service, cacheKey);

			if (!patConfigured) {
				// A deploy without a PAT cannot render, but a README embed
				// should not go blank over it. Serve the last good card - as
				// the trophy route already does - and leave the misconfiguration
				// visible in the logs and in ?debug=1, which still reports the
				// validation failure. The stale TTL is short, so the mistake is
				// re-checked constantly rather than papered over.
				if (cached && !debug) {
					const fresh =
						Date.now() < cached.freshUntilMs &&
						!shouldRefreshRender(url, cached);
					diag.cache = {
						...(diag.cache as Record<string, unknown>),
						status: fresh ? "hit" : "stale",
						ageMs: Date.now() - cached.storedAtMs,
					};
					diag.timing = { totalMs: Date.now() - t0 };
					markCacheStatus(res, fresh ? "hit" : "stale");
					return sendSuccessSvg(
						res,
						cached.svg,
						fresh ? ttlForCacheHit(cached, cacheSeconds) : STALE_SERVE_SECONDS,
					);
				}
				if (debug) {
					return sendDebugJson(res, {
						...diag,
						stage: "validation",
						error: `Set PAT_1 (or GITHUB_TOKEN) in Vercel for ${cfg.service}`,
						code: cfg.rateLimitCode,
					});
				}
				return sendErrorSvg(
					req,
					res,
					`Set PAT_1 (or GITHUB_TOKEN) in Vercel for ${cfg.service}`,
					cfg.rateLimitCode,
				);
			}

			// Timings are recorded inside the producer, which only runs when
			// this request is the one doing the work. A cache hit therefore
			// reports no fetchMs at all rather than a misleading zero.
			const timing: Record<string, unknown> = {};
			const target = username;
			const outcome = await renderWithFallback({
				service: cfg.service,
				cacheKey,
				freshSeconds,
				// Read once above, to survive a missing PAT; reused here.
				cached,
				bypassCache: Boolean(requestToken),
				refresh: shouldRefreshRender(url, cached),
				maintenance,
				// The budget bounds the whole response, so the time already
				// spent on validation and cache lookup counts
				// against it.
				deadlineMs: remainingRenderBudget(t0, !maintenance && Boolean(cached)),
				produce: async () => {
					const tFetch0 = Date.now();
					const data = await cfg.fetchData(target, url, requestToken);
					timing.fetchMs = Date.now() - tFetch0;

					const tRender0 = Date.now();
					const prepared = cfg.prepareRender?.(url, diag);
					const svg = cfg.renderSvg(data, url, prepared);
					// Never send an empty body: route to the error path instead so
					// embedders always receive a renderable SVG.
					if (!svg) emptyRenderer(cfg.service);
					timing.renderMs = Date.now() - tRender0;
					return { svg, headers: {} };
				},
			}).catch((err: unknown) => {
				// The usual cause is the render budget, which says nothing about
				// timing. Stamp what we do know, so `?debug=1` names the cause
				// instead of an empty `timing` and a `cache` block with no status.
				diag.timing = { ...timing, totalMs: Date.now() - t0 };
				diag.cache = {
					...(diag.cache as Record<string, unknown>),
					status: cached ? "stale" : "miss",
					ageMs: cached ? Date.now() - cached.storedAtMs : 0,
				};
				throw err;
			});

			diag.timing = { ...timing, totalMs: Date.now() - t0 };
			diag.cache = {
				...(diag.cache as Record<string, unknown>),
				...describeCacheOutcome(outcome),
			};
			const serveSeconds = ttlForOutcome(outcome, cacheSeconds);
			if (debug) {
				return sendDebugJson(res, {
					...diag,
					ok: true,
					stage: "done",
					render: {
						bytes: outcome.svg.length,
						cacheSeconds: requestToken ? 0 : serveSeconds,
					},
				});
			}
			for (const [key, value] of Object.entries(outcome.headers)) {
				try {
					res.setHeader(key, value);
				} catch {}
			}
			markCacheStatus(res, outcome.status);
			// Always 200 + full SVG with ETag set (never 304-empty).
			return sendSuccessSvg(
				res,
				outcome.svg,
				requestToken ? null : serveSeconds,
			);
		} catch (_err) {
			return handleRouteError(req, res, _err, {
				service: cfg.service,
				code: cfg.internalCode,
				debug,
				diag,
				username,
				requestToken,
			});
		}
	};
}
