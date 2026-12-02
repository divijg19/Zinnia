import type { VercelRequest, VercelResponse } from "@vercel/node";
import {
	setShortCacheHeaders,
	setSvgHeaders,
} from "../../lib/canonical/http_cache.js";
import { statusCardSvg } from "../../lib/status-svg.js";
import { getGithubPATWithKeyForServiceAsync } from "../../lib/tokens.js";
import { renderLocalTrophy, renderTrophySVG } from "../src/renderer.js";

const cacheOverride =
	process.env.TROPHY_CACHE_SECONDS || process.env.CACHE_SECONDS;
const defaultErrorSeconds =
	Number.parseInt(cacheOverride || "172800", 10) || 172800;

function svgError(message: string, cacheSeconds = defaultErrorSeconds) {
	return new Response(statusCardSvg(message), {
		headers: {
			"Content-Type": "image/svg+xml; charset=utf-8",
			"Cache-Control": `public, max-age=${cacheSeconds}, s-maxage=${cacheSeconds}, stale-while-revalidate=300`,
		},
	});
}

export async function handleWeb(req: Request): Promise<Response> {
	const { searchParams } = new URL(req.url);
	const username = searchParams.get("username");
	if (!username) return svgError("Missing ?username=...");

	const cacheSeconds =
		Number.parseInt(
			process.env.TROPHY_CACHE_SECONDS || process.env.CACHE_SECONDS || "300",
			10,
		) || 300;
	const token = searchParams.has("token")
		? searchParams.get("token")
		: (await getGithubPATWithKeyForServiceAsync("trophy"))?.token;
	try {
		const svg = token
			? await renderLocalTrophy(username, token, searchParams)
			: renderTrophySVG({
					username,
					theme: searchParams.get("theme") || undefined,
					title: searchParams.get("title") || undefined,
					columns: Number(searchParams.get("columns") || "4") || 4,
				});
		const headers = new Headers();
		const writer = {
			setHeader: (name: string, value: unknown) =>
				headers.set(name, String(value)),
		};
		setSvgHeaders(writer);
		setShortCacheHeaders(writer, cacheSeconds);
		return new Response(svg, { headers });
	} catch (error) {
		console.error("trophy: local render failed", error);
		if (token) return svgError("trophy: local render failed", cacheSeconds);
		return new Response(
			'<svg xmlns="http://www.w3.org/2000/svg" width="600" height="60"><rect width="100%" height="100%" fill="#111827"/></svg>',
			{ headers: { "Content-Type": "image/svg+xml; charset=utf-8" } },
		);
	}
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
	try {
		const proto = (req.headers["x-forwarded-proto"] || "https").toString();
		const host = (req.headers.host || "localhost").toString();
		const url = new URL(req.url || "/", `${proto}://${host}`);
		const headers = new Headers();
		for (const [name, value] of Object.entries(req.headers)) {
			if (Array.isArray(value)) headers.set(name, value.join(", "));
			else if (typeof value === "string") headers.set(name, value);
		}
		const response = await handleWeb(
			new Request(url, { method: req.method, headers }),
		);
		res.status(response.status);
		for (const [key, value] of response.headers) res.setHeader(key, value);
		return res.send(await response.text());
	} catch {
		setSvgHeaders(res);
		setShortCacheHeaders(res, 60);
		res.status(200);
		return res.send(statusCardSvg("trophy: internal error"));
	}
}
