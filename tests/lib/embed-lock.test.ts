import type { VercelRequest, VercelResponse } from "@vercel/node";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { rejectLockedEmbed } from "../../lib/embed-lock.js";
import { headerValue, makeReq, makeRes } from "../_testShim";

beforeEach(() => vi.stubEnv("EMBED_LOCK", "1"));
afterEach(() => vi.unstubAllEnvs());

const query =
	"username=divijg19&theme=watchdog&show_icons=true&hide_border=true";
const stats = `/api/stats?${query}`;
function applyLock(
	path: string,
	headers: Record<string, string> = {},
	route = "/api/stats",
) {
	const req = makeReq(path, headers);
	const res = makeRes();
	const denied = rejectLockedEmbed(
		req as unknown as VercelRequest,
		res as unknown as VercelResponse,
		new URL(path, "https://preview.example"),
		route,
	);
	return { denied, res };
}

it("allows the exact card by short URL or supported alias, independent of host and order", () => {
	expect(applyLock(`/stats?${query}`).denied).toBe(false);
	expect(
		applyLock(
			"/api/stats?hide_border=true&show_icons=true&theme=watchdog&user=divijg19&debug=1",
		).denied,
	).toBe(false);
});

it.each([
	`${stats}&username=someone-else`,
	`${stats}&user=divijg19`,
	`${stats}&theme=watchdog`,
	stats.replace("watchdog", "dark"),
	`${stats}&cache=600`,
	`${stats}&force_refresh=1`,
	`${stats}&_unknown=1`,
	`${stats}&_refresh=0`,
	`${stats}&debug=true`,
])("rejects ambiguous or unlisted options: %s", (path) => {
	expect(applyLock(path).denied).toBe(true);
});

it("rejects LeetCode aliases and path usernames, and binds matches to the handler", () => {
	const path = "/api/leetcode";
	expect(
		applyLock(`${path}?user=divijg19&theme=watchdog`, {}, path).denied,
	).toBe(true);
	expect(applyLock(`${path}/divijg19?theme=watchdog`, {}, path).denied).toBe(
		true,
	);
	expect(applyLock(stats, {}, path).denied).toBe(true);
});

it("redirects a browser navigation but renders a denial SVG for images", () => {
	const path = stats.replace("divijg19", "someone-else");
	const browser = applyLock(path, { "sec-fetch-mode": "navigate" }).res;
	expect(browser._status()).toBe(303);
	expect(headerValue(browser, "location")).toBe("/embed-locked");
	expect(headerValue(browser, "cache-control")).toBe("no-store");

	const image = applyLock(path, { "sec-fetch-mode": "no-cors" }).res;
	expect(image._status()).toBe(200);
	expect(image._body()).toContain('viewBox="0 0 720 60"');
	expect(image._body()).toContain("ZINNIA_ERR:EMBED_LOCKED");
	expect(headerValue(image, "location")).toBeUndefined();
});

it("fails closed for an invalid setting and remains opt-in", () => {
	vi.stubEnv("EMBED_LOCK", "yes");
	expect(applyLock(stats).res._body()).toContain(
		"ZINNIA_ERR:EMBED_LOCK_UNAVAILABLE",
	);
	vi.stubEnv("EMBED_LOCK", undefined);
	expect(applyLock(stats.replace("divijg19", "someone-else")).denied).toBe(
		false,
	);
});
