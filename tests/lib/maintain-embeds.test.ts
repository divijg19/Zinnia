import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { maintainEmbeds } from "../../scripts/maintain-embeds.ts";

const svg = '<svg width="10" height="10" viewBox="0 0 10 10"></svg>';
const cardResponse = () =>
	new Response(svg, {
		headers: {
			"content-type": "image/svg+xml",
			"cache-control": "public, max-age=60",
			etag: '"fixture"',
			"x-cache-status": "hit",
		},
	});

beforeEach(() => {
	for (const key of [
		"BASE",
		"WARM_OVERRIDE",
		"EMBEDS_REFRESH_TOKEN",
		"EMBEDS_REDIS_REST_URL",
		"EMBEDS_REDIS_READ_ONLY_TOKEN",
	]) {
		vi.stubEnv(key, undefined);
	}
	vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

it.each([false, true])(
	"keeps production credentials off custom origins (warm override: %s)",
	async (warm) => {
		vi.stubEnv("BASE", "https://preview.example");
		vi.stubEnv("WARM_OVERRIDE", String(warm));
		vi.stubEnv("EMBEDS_REFRESH_TOKEN", "fixture-token");
		vi.stubEnv("EMBEDS_REDIS_REST_URL", "https://redis.example");
		vi.stubEnv("EMBEDS_REDIS_READ_ONLY_TOKEN", "fixture-read-token");
		const calls: string[] = [];
		vi.stubGlobal(
			"fetch",
			async (request: string | URL, options?: RequestInit) => {
				const url = new URL(request);
				expect(url.hostname).toBe("preview.example");
				expect(
					new Headers(options?.headers).has("x-zinnia-refresh-token"),
				).toBe(false);
				calls.push(url.searchParams.has("_refresh") ? "refresh" : "serve");
				return cardResponse();
			},
		);
		const result = await maintainEmbeds();
		expect(result.ok).toBe(true);
		expect(calls).toEqual(
			warm
				? [...Array(5).fill("serve"), ...Array(5).fill("refresh")]
				: Array(5).fill("serve"),
		);
		expect(result.summary).toContain(
			warm ? "already fresh" : "skipped (check-only)",
		);
		expect(result.summary).toContain("skipped (custom origin)");
	},
);

it("supports manifest maintenance without Redis credentials", async () => {
	vi.stubEnv("EMBEDS_REFRESH_TOKEN", "fixture-token");
	const calls: string[] = [];
	vi.stubGlobal(
		"fetch",
		async (request: string | URL, options?: RequestInit) => {
			const url = new URL(request);
			if (!url.searchParams.has("_refresh")) {
				calls.push("serve");
				return cardResponse();
			}
			calls.push("refresh");
			expect(new Headers(options?.headers).get("x-zinnia-refresh-token")).toBe(
				"fixture-token",
			);
			return Response.json(
				{ ok: true, cache: { status: "miss" } },
				{
					headers: { "x-zinnia-refresh": "authenticated" },
				},
			);
		},
	);
	const result = await maintainEmbeds();
	expect(result.ok).toBe(true);
	expect(calls).toEqual([
		...Array(5).fill("serve"),
		...Array(5).fill("refresh"),
	]);
	expect(result.summary).toMatch(
		/rendered \(\d+ ms, cache: miss\) \| not configured/,
	);
});

it("reports a due Redis snapshot that did not advance even though serving and refresh passed", async () => {
	vi.stubEnv("EMBEDS_REDIS_REST_URL", "https://redis.example");
	vi.stubEnv("EMBEDS_REDIS_READ_ONLY_TOKEN", "fixture-read-token");
	const now = Date.now();
	vi.spyOn(Date, "now").mockReturnValue(now);
	const old = JSON.stringify({
		v: 1,
		ts: now - 6 * 3600_000,
		fresh: 86400,
		svg,
	});
	vi.stubGlobal("fetch", async (request: string | URL) =>
		new URL(request).hostname === "redis.example"
			? Response.json({ result: old })
			: cardResponse(),
	);
	const result = await maintainEmbeds();
	expect(result.ok).toBe(false);
	expect(result.summary).toContain("already fresh");
	expect(result.summary).toContain(
		"fresh, publication not verified (21600 s → 21600 s)",
	);
});
