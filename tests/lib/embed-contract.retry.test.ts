import { afterEach, describe, expect, it, vi } from "vitest";
import {
	fetchCard,
	reportFailedAttempts,
	SMOKE_BUDGET_MS,
	WARM_BUDGET_MS,
} from "../../scripts/lib/embed-contract";

/**
 * A retry is only a retry if it reaches the origin again. Error cards carry a
 * 60s shared-cache lifetime, so reusing the cache-busted URL measured 17ms on
 * the second attempt - the cached error card, not a fresh render. These tests
 * pin both the fresh URL per attempt and the diagnostics the old code dropped.
 */

type FakeResponse = {
	status: number;
	headers: { get(name: string): string | null };
	text(): Promise<string>;
};

const HEALTHY_SVG =
	'<svg xmlns="http://www.w3.org/2000/svg" width="600" height="100" viewBox="0 0 600 100"></svg>';
const ERROR_SVG =
	'<svg xmlns="http://www.w3.org/2000/svg" width="600" height="60" viewBox="0 0 600 60"><text>oops</text></svg>\n<!-- ZINNIA_ERR:STATS_INTERNAL -->';

function response(
	body: string,
	cacheStatus: string | null = "miss",
): FakeResponse {
	const headers = new Map<string, string>([
		["content-type", "image/svg+xml; charset=utf-8"],
		["etag", '"abc"'],
		["cache-control", "public, max-age=86400"],
	]);
	if (cacheStatus !== null) headers.set("x-cache-status", cacheStatus);
	return {
		status: 200,
		headers: { get: (name) => headers.get(name.toLowerCase()) ?? null },
		text: async () => body,
	};
}

const healthy = () => response(HEALTHY_SVG);
const errorCard = () => response(ERROR_SVG, "transient");

/** Stub fetch with a queue of responses; returns the URLs it was called with. */
function mockFetch(responses: FakeResponse[]): string[] {
	const calls: string[] = [];
	const last = responses[responses.length - 1] ?? healthy();
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string) => {
			calls.push(String(url));
			return responses.shift() ?? last;
		}),
	);
	return calls;
}

const CARD_URL = "https://cards.test/api/stats?username=divijg19&_cb=first";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("fetchCard retries", () => {
	it("uses a fresh cache-buster for every retry and stops on a healthy card", async () => {
		const calls = mockFetch([errorCard(), errorCard(), healthy()]);

		const result = await fetchCard(CARD_URL, 5000, 2);

		expect(calls).toHaveLength(3);
		expect(calls[0]).toBe(CARD_URL);
		expect(new Set(calls).size).toBe(3);
		for (const call of calls) {
			expect(new URL(call).searchParams.get("_cb")).toBeTruthy();
		}
		expect(result.attempts).toBe(3);
		expect(result.problems).toEqual([]);
		expect(result.history).toHaveLength(3);
		expect(result.history[0]?.problems).toContain(
			"error card (ZINNIA_ERR:STATS_INTERNAL)",
		);
		expect(result.history[2]?.problems).toEqual([]);
	});

	it("keeps every failed attempt's diagnostic when none recovers", async () => {
		mockFetch([errorCard()]);

		const result = await fetchCard(CARD_URL, 5000, 1);

		expect(result.attempts).toBe(2);
		expect(result.problems).toContain("error card (ZINNIA_ERR:STATS_INTERNAL)");
		expect(result.history).toHaveLength(2);
		for (const attempt of result.history) {
			expect(attempt.problems).toContain(
				"error card (ZINNIA_ERR:STATS_INTERNAL)",
			);
			expect(attempt.cacheStatus).toBe("transient");
		}
	});

	it("does not fetch again after the first healthy response", async () => {
		const calls = mockFetch([healthy()]);

		const result = await fetchCard(CARD_URL, 5000, 2, 1000);

		expect(calls).toHaveLength(1);
		expect(result.attempts).toBe(1);
		expect(result.history).toHaveLength(1);
	});

	it("waits the configured delay before retrying", async () => {
		mockFetch([errorCard(), healthy()]);

		const started = Date.now();
		const result = await fetchCard(CARD_URL, 5000, 1, 25);

		expect(Date.now() - started).toBeGreaterThanOrEqual(20);
		expect(result.attempts).toBe(2);
	});

	it("retries a stale refresh but accepts a fresh cache hit", async () => {
		const calls = mockFetch([
			response(HEALTHY_SVG, "stale"),
			response(HEALTHY_SVG, "hit"),
		]);
		const result = await fetchCard(`${CARD_URL}&_refresh=1`, 5000, 1, 0, true);
		expect(calls).toHaveLength(2);
		expect(new URL(calls[1] as string).searchParams.get("_refresh")).toBe("1");
		expect(result.history[0]?.problems).toContain(
			"refresh served a previous card (stale)",
		);
		expect(result.problems).toEqual([]);
	});

	it.each(["stale", "fallback"])(
		"serves %s in smoke but fails refresh verification",
		async (status) => {
			mockFetch([response(HEALTHY_SVG, status)]);
			const result = await fetchCard(
				`${CARD_URL}&_refresh=1`,
				5000,
				0,
				0,
				true,
			);
			expect(result.problems).toContain(
				`refresh served a previous card (${status})`,
			);
			expect((await fetchCard(CARD_URL, SMOKE_BUDGET_MS)).problems).toEqual([]);
		},
	);

	it.each([null, "unknown"])(
		"rejects an unverified refresh status (%s)",
		async (status) => {
			mockFetch([response(HEALTHY_SVG, status)]);
			const result = await fetchCard(
				`${CARD_URL}&_refresh=1`,
				WARM_BUDGET_MS,
				0,
				0,
				true,
			);
			expect(result.problems).toEqual([
				`refresh was not verified (X-Cache-Status=${status ?? "-"})`,
			]);
		},
	);

	it("allows a 6100ms render when warming and fails it in smoke", async () => {
		let now = 0;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		vi.stubGlobal("fetch", async () => {
			now += 6100;
			return healthy();
		});
		const warm = await fetchCard(
			`${CARD_URL}&_refresh=1`,
			WARM_BUDGET_MS,
			0,
			0,
			true,
		);
		const smoke = await fetchCard(CARD_URL, SMOKE_BUDGET_MS);
		expect(warm.ms).toBe(6100);
		expect(warm.problems).toEqual([]);
		expect(smoke.problems).toEqual(["6100ms exceeds 5000ms budget"]);
	});

	it("reports an error card from a failed attempt even after a successful retry", async () => {
		mockFetch([errorCard(), healthy()]);
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const result = await fetchCard(
			`${CARD_URL}&_refresh=1`,
			WARM_BUDGET_MS,
			1,
			0,
			true,
		);
		expect(result.problems).toEqual([]);
		reportFailedAttempts(result);
		expect(log).toHaveBeenCalledWith(expect.stringContaining("attempt 1/2"));
		expect(log).toHaveBeenCalledWith(
			expect.stringContaining("ZINNIA_ERR:STATS_INTERNAL"),
		);
		expect(log).not.toHaveBeenCalledWith(
			expect.stringContaining("attempt 2/2"),
		);
	});
});
