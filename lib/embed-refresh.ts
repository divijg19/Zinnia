import { createHash, timingSafeEqual } from "node:crypto";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { isManifestCard } from "./embed-lock.js";

const digest = (value: string) => createHash("sha256").update(value).digest();

/** Extend the render budget only for authenticated, non-cacheable manifest probes. */
export function authorizeEmbedRefresh(
	req: VercelRequest,
	res: VercelResponse,
	url: URL,
	route: string,
): boolean {
	const secret = process.env.EMBEDS_REFRESH_TOKEN;
	const supplied = req.headers["x-zinnia-refresh-token"];
	if (
		!secret ||
		typeof supplied !== "string" ||
		url.searchParams.get("_refresh") !== "1" ||
		url.searchParams.get("debug") !== "1" ||
		!timingSafeEqual(digest(secret), digest(supplied)) ||
		!isManifestCard(url, route)
	)
		return false;
	res.setHeader("X-Zinnia-Refresh", "authenticated");
	return true;
}
