import type { VercelRequest, VercelResponse } from "@vercel/node";
import manifest from "../config/embeds.json" with { type: "json" };
import {
	isValidUsername,
	setEtagAndAlwaysSend200,
	setSvgHeaders,
} from "./canonical/http_cache.js";
import { embedIdentity } from "./card-identity.js";
import { statusCardSvg } from "./status-svg.js";

const cardPaths = new Set([
	"/api/stats",
	"/api/top-langs",
	"/api/streak",
	"/api/trophy",
	"/api/leetcode",
]);
const instructions = "/embed-locked";

function lockedCardIdentity(url: URL, allowControls: boolean): string | null {
	if (!cardPaths.has(url.pathname) || url.hash) return null;
	const params = new URLSearchParams();
	const seen = new Set<string>();
	for (const [key, value] of url.searchParams) {
		if (seen.has(key)) return null;
		seen.add(key);
		if (key === "_cb" || key === "_refresh" || key === "debug") {
			if (!allowControls || (key !== "_cb" && value !== "1")) return null;
			continue;
		}
		if (key === "cache" || key === "force_refresh" || key.startsWith("_")) {
			return null;
		}
		params.set(key, value);
	}
	const username = params.get("username");
	const user = params.get("user");
	if (
		(user !== null &&
			(username !== null || url.pathname === "/api/leetcode")) ||
		!isValidUsername(username ?? user)
	) {
		return null;
	}
	const card = new URL(url.pathname, "https://cards.invalid");
	card.search = params.toString();
	return embedIdentity(card.href);
}

function loadAllowedCards(paths: readonly { path: string }[]): Set<string> {
	if (!paths.length) throw new Error("the embed manifest has no cards");
	const allowed = new Set<string>();
	for (const { path } of paths) {
		if (typeof path !== "string" || !path.startsWith("/api/")) {
			throw new Error("embed paths must use the canonical /api/ URL");
		}
		const url = new URL(path, "https://cards.invalid");
		const key = lockedCardIdentity(url, false);
		if (!key || allowed.has(key)) {
			throw new Error("invalid or duplicate card in the embed manifest");
		}
		allowed.add(key);
	}
	return allowed;
}

let allowedCards: Set<string> | null | undefined;
function configuredCards(): Set<string> | null {
	if (allowedCards === undefined) {
		try {
			allowedCards = loadAllowedCards(manifest.embeds);
		} catch (error) {
			console.error("EMBED_LOCK: invalid card allowlist", error);
			allowedCards = null;
		}
	}
	return allowedCards;
}

export function isManifestCard(url: URL, route: string): boolean {
	// Vercel's short URLs can reach the same function as its /api/ URL.
	const card = new URL(url);
	if (card.pathname === route.slice("/api".length)) card.pathname = route;
	const key = card.pathname === route ? lockedCardIdentity(card, true) : null;
	return Boolean(key && configuredCards()?.has(key));
}

const deniedSvg = statusCardSvg(
	"Profile card blocked. See /embed-locked for self-hosting instructions.",
	"ZINNIA_ERR:EMBED_LOCKED",
	720,
);
const unavailableSvg = statusCardSvg(
	"This deployment's card configuration is unavailable.",
	"ZINNIA_ERR:EMBED_LOCK_UNAVAILABLE",
);

/** Return true if the request was answered by the lock. */
export function rejectLockedEmbed(
	req: VercelRequest,
	res: VercelResponse,
	url: URL,
	route: string,
): boolean {
	const setting = process.env.EMBED_LOCK;
	if (!setting) return false;
	const allowed = setting === "1" ? configuredCards() : null;
	if (allowed && isManifestCard(url, route)) return false;

	res.setHeader("Cache-Control", "no-store");
	if (req.headers["sec-fetch-mode"] === "navigate") {
		res.setHeader("Vary", "Sec-Fetch-Mode");
		res.setHeader("Location", instructions);
		res.status(303);
		res.send("");
	} else {
		// Image proxies may discard non-2xx bodies; return a marked SVG, not a card.
		const svg = allowed ? deniedSvg : unavailableSvg;
		setSvgHeaders(res);
		res.setHeader("Vary", "Accept-Encoding, Sec-Fetch-Mode");
		res.setHeader("X-Cache-Status", "transient");
		setEtagAndAlwaysSend200(res, svg);
		res.status(200);
		res.send(svg);
	}
	return true;
}
