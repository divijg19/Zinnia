import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import {
	describeCacheOutcome,
	getDebugFlag,
	newDiag,
	sendDebugJson,
} from "../lib/debug.js";
import { rejectLockedEmbed } from "../lib/embed-lock.js";
import { authorizeEmbedRefresh } from "../lib/embed-refresh.js";
import {
	emptyRenderer,
	handleRouteError,
	sendErrorSvg,
	validationFailure,
} from "../lib/errors.js";
import { importByPath } from "../lib/loader/index.js";
import {
	filterThemeParam,
	isValidUsername,
	resolveCachePolicy,
	safeUrl,
} from "../lib/params.js";
import {
	getCachedRender,
	markCacheStatus,
	remainingRenderBudget,
	renderCacheKey,
	renderWithFallback,
	shouldRefreshRender,
	ttlForOutcome,
} from "../lib/render-cache.js";
import {
	asWebCache,
	getCacheAdapterForService,
	pickForwardedHeaders,
	sendSuccessSvg,
} from "./_utils.js";

class LeetCodeBuildMissing extends Error {}

const CORE_PATH = "leetcode/packages/core/dist/index.js";

async function loadLeetCodeCore() {
	const packaged = fileURLToPath(new URL(`../${CORE_PATH}`, import.meta.url));
	const local = path.resolve(CORE_PATH);
	let filename = packaged;
	if (!fs.existsSync(packaged)) {
		if (packaged === local || !fs.existsSync(local)) {
			throw new LeetCodeBuildMissing(
				"Missing compiled leetcode core (run build)",
			);
		}
		filename = local;
		if (
			process.env.LOADER_DEBUG === "1" &&
			process.env.LEETCODE_DEBUG === "1"
		) {
			console.debug("leetcode: using cwd fallback ->", filename);
		}
	}
	return (await importByPath(
		filename,
	)) as typeof import("../leetcode/packages/core/src/index.js");
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
	let debug = false;
	let username: string | undefined;
	const diag = newDiag("leetcode");
	try {
		const url = safeUrl(req, "/api/leetcode");
		if (rejectLockedEmbed(req, res, url, "/api/leetcode")) return;
		const maintenance = authorizeEmbedRefresh(req, res, url, "/api/leetcode");
		debug = getDebugFlag(url);
		const t0 = Date.now();
		// path param support: /api/leetcode/<username>
		const parts = url.pathname.replace(/^\//, "").split("/");
		if (parts[0] === "api" && parts[1] === "leetcode" && parts[2]) {
			url.searchParams.set("username", parts[2]);
		}
		const rawUsername = url.searchParams.get("username");
		if (!isValidUsername(rawUsername)) {
			return validationFailure(req, res, {
				debug,
				diag,
				username: rawUsername,
			});
		}
		username = rawUsername ?? undefined;

		const config = Object.fromEntries(url.searchParams.entries()) as Record<
			string,
			string
		>;
		// Minimal Node-safe sanitization to avoid importing worker-only code.
		// Ensure required fields and set safe defaults. Extensions are optional.
		if (!config.username?.trim() || !isValidUsername(config.username)) {
			return validationFailure(req, res, {
				debug,
				diag,
				username: config.username,
			});
		}
		type SanitizedOptions = {
			username: string;
			site: string;
			width: number;
			height: number;
			css: string[];
			font: string;
			animation: boolean;
			theme: string | { light: string; dark: string };
			cache: number;
		};

		const sanitized: SanitizedOptions = {
			username: config.username.trim(),
			site: (config.site || "us").toLowerCase(),
			width: parseInt(config.width || "500", 10) || 500,
			height: parseInt(config.height || "200", 10) || 200,
			css: [] as string[],
			font: (config.font?.trim() || "baloo_2") as string,
			animation:
				config.animation !== undefined
					? !/^false|0|no$/i.test((config.animation || "").trim())
					: true,
			// A single default theme, not a light/dark pair. The pair meant an
			// unrecognised `theme` value resolved to light/dark rather than to the
			// theme that was asked for, and light/dark takes the dual-theme path
			// where the theme's gradient defs are not emitted.
			theme: "default",
			cache: 60,
		};

		diag.params = {
			username: sanitized.username,
			theme: config.theme ?? "default",
			animation: sanitized.animation,
		};
		diag.validation = {
			username: true,
			// The LeetCode API needs no GitHub token.
			patConfigured: true,
		};

		// Parse theme= param (supports "name" or "light,dark"); filter unsupported single names
		if (config.theme?.trim()) {
			filterThemeParam(url);
			// Re-read after filtering: names the registry does not know are
			// dropped above. When every name is rejected the param is deleted and
			// the card keeps the `default` theme set above, which is a real theme
			// rather than the unstyled base palette.
			const themeValue = (url.searchParams.get("theme") || "").trim();
			const themes = themeValue ? themeValue.split(",") : [];
			if (themes.length > 0) {
				sanitized.theme =
					themes.length === 1 || themes[1] === ""
						? themes[0]?.trim() || "default"
						: {
								light: themes[0]?.trim() || "default",
								dark: themes[1]?.trim() || "default",
							};
			}
		}

		const { freshSeconds, responseSeconds: cacheSeconds } = resolveCachePolicy(
			url,
			["LEETCODE_CACHE_SECONDS", "CACHE_SECONDS"],
			86400,
		);
		const cacheKey = renderCacheKey(url);
		diag.cache = { key: cacheKey, ttlSeconds: cacheSeconds };
		const cached = await getCachedRender("leetcode", cacheKey);

		const tRender0 = Date.now();
		const timing: Record<string, unknown> = {};
		const outcome = await renderWithFallback({
			service: "leetcode",
			cacheKey,
			freshSeconds,
			cached,
			refresh: shouldRefreshRender(url, cached),
			maintenance,
			deadlineMs: remainingRenderBudget(t0, !maintenance && Boolean(cached)),
			produce: async () => {
				const {
					Generator,
					FontExtension,
					AnimationExtension,
					ThemeExtension,
					HeatmapExtension,
					ActivityExtension,
					ContestExtension,
				} = await loadLeetCodeCore();
				const extensions = [FontExtension, AnimationExtension, ThemeExtension];
				switch (config.ext || config.extension) {
					case "activity":
						extensions.push(ActivityExtension);
						break;
					case "contest":
						extensions.push(ContestExtension);
						break;
					case "heatmap":
						extensions.push(HeatmapExtension);
						break;
				}
				// Both arguments used to be placeholders: `null` disabled the
				// Generator's own KV data cache, so every embed view re-queried
				// LeetCode's GraphQL endpoint, and `{}` sent that request with no
				// headers at all - which is how an anonymous-looking request from a
				// shared egress address draws a rate limit. A rate limit then became
				// a fabricated card. `leetcode/api/index.ts` accepted the caller's
				// headers as a parameter for this reason.
				const generator = new Generator(
					asWebCache(getCacheAdapterForService("leetcode")) as unknown as Cache,
					pickForwardedHeaders(req.headers),
				);
				generator.verbose = false;
				const svgOut = await generator.generate({
					...sanitized,
					// The core's type only declares "us", but the route has
					// historically passed other site values through unchanged.
					site: sanitized.site as "us",
					extensions,
				});
				if (!svgOut) emptyRenderer("leetcode");
				return { svg: svgOut, headers: {} };
			},
		});
		if (outcome.status !== "hit") timing.renderMs = Date.now() - tRender0;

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
				render: { bytes: outcome.svg.length, cacheSeconds: serveSeconds },
			});
		}
		markCacheStatus(res, outcome.status);
		// Always 200 + full body with ETag set. Some embedders treat a 304
		// without a body as an error, so never send a bare 304.
		return sendSuccessSvg(res, outcome.svg, serveSeconds);
	} catch (err) {
		if (err instanceof LeetCodeBuildMissing && !debug) {
			return sendErrorSvg(req, res, err.message, "LEETCODE_BUILD_MISSING");
		}
		return handleRouteError(req, res, err, {
			service: "leetcode",
			code:
				err instanceof LeetCodeBuildMissing
					? "LEETCODE_BUILD_MISSING"
					: "LEETCODE_INTERNAL",
			debug,
			diag,
			username,
		});
	}
}
