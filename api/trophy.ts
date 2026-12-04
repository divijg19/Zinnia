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
	validationFailure,
} from "../lib/errors.js";
import { importByPath } from "../lib/loader/index.js";
import { filterThemeParam, getUsername, safeUrl } from "../lib/params.js";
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
	getGithubPATWithKeyForServiceAsync,
	hasAnyPatEnv,
} from "../lib/tokens.js";
import { resolveCachePolicy, sendSuccessSvg } from "./_utils.js";

const rendererPath = fileURLToPath(
	new URL("./_build/trophy/renderer.js", import.meta.url),
);

async function loadRenderer() {
	const { renderLocalTrophy } = (await importByPath(
		rendererPath,
	)) as typeof import("../trophy/src/renderer.js");
	if (typeof renderLocalTrophy !== "function") {
		throw new Error("Compiled Trophy renderer is missing renderLocalTrophy");
	}
	if (process.env.TROPHY_DEBUG === "1") {
		console.debug("trophy: using compiled renderer", rendererPath);
	}
	return renderLocalTrophy;
}

function trophyParams(url: URL, theme: string): URLSearchParams {
	const params = new URLSearchParams(url.searchParams);
	const columnsRaw = Number.parseInt(
		params.get("columns") || params.get("cols") || "-1",
		10,
	);
	const columns =
		Number.isFinite(columnsRaw) && columnsRaw > 0 ? columnsRaw : -1;
	const columnRaw = Number.parseInt(
		params.get("column") || String(columns),
		10,
	);
	const column =
		Number.isFinite(columnRaw) && (columnRaw === -1 || columnRaw > 0)
			? columnRaw
			: columns;
	const row = Number.parseInt(
		params.get("row") || params.get("rows") || "-1",
		10,
	);
	if (theme) params.set("theme", theme);
	params.set("columns", String(columns));
	params.set("column", String(column));
	params.set("row", String(Number.isFinite(row) ? row : -1));
	return params;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
	let debug = false;
	let username: string | undefined;
	const diag = newDiag("trophy");
	try {
		const url = safeUrl(req, "/api/trophy");
		if (rejectLockedEmbed(req, res, url, "/api/trophy")) return;
		const maintenance = authorizeEmbedRefresh(req, res, url, "/api/trophy");
		debug = getDebugFlag(url);
		const startedAt = Date.now();
		const user = getUsername(url, ["username", "user"]);
		if (!user) {
			return validationFailure(req, res, {
				debug,
				diag,
				username: url.searchParams.get("username"),
			});
		}
		username = user;

		filterThemeParam(url);
		const theme = (url.searchParams.get("theme") || "").toLowerCase();
		diag.params = { username, theme };
		diag.validation = { username: true, patConfigured: hasAnyPatEnv() };
		const { freshSeconds, responseSeconds: cacheSeconds } = resolveCachePolicy(
			url,
			["TROPHY_CACHE_SECONDS", "CACHE_SECONDS"],
			86400,
		);
		const cacheKey = renderCacheKey(url);
		diag.cache = { key: cacheKey, ttlSeconds: cacheSeconds };
		const cached = await getCachedRender("trophy", cacheKey);
		const renderStartedAt = Date.now();
		const outcome = await renderWithFallback({
			service: "trophy",
			cacheKey,
			freshSeconds,
			cached,
			refresh: shouldRefreshRender(url, cached),
			maintenance,
			deadlineMs: remainingRenderBudget(
				startedAt,
				!maintenance && Boolean(cached),
			),
			produce: async () => {
				const render = await loadRenderer();
				const pat = await getGithubPATWithKeyForServiceAsync("trophy");
				const svg = await render(
					user,
					pat?.token ?? "",
					trophyParams(url, theme),
				);
				if (!svg) emptyRenderer("trophy");
				return svg;
			},
		});
		diag.timing = {
			totalMs: Date.now() - startedAt,
			...(outcome.status === "hit"
				? {}
				: { renderMs: Date.now() - renderStartedAt }),
		};
		diag.cache = { ...diag.cache, ...describeCacheOutcome(outcome) };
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
		return sendSuccessSvg(res, outcome.svg, serveSeconds);
	} catch (err) {
		return handleRouteError(req, res, err, {
			service: "trophy",
			code: "TROPHY_INTERNAL",
			debug,
			diag,
			username,
		});
	}
}
