import { afterEach, expect, it, vi } from "vitest";
import { fetchStats } from "../../stats/src/fetchers/stats.js";
import { fetchTopLanguages } from "../../stats/src/fetchers/top-languages.js";

afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});

it("uses the request token for both stats pages, commit search, and public languages", async () => {
	vi.stubEnv("FETCH_MULTI_PAGE_STARS", "true");
	vi.stubEnv("PAT_1", "deployment-token");
	const upstream = vi.fn(async (url: string, init: RequestInit) => {
		const authorization = new Headers(init.headers).get("authorization");
		if (url.includes("/search/commits")) {
			expect(authorization).toBe("token request-token");
			return Response.json({ total_count: 42 });
		}

		const { query, variables } = JSON.parse(String(init.body));
		expect(query).toMatch(/repositories\([^)]*\bprivacy:\s*PUBLIC\b/);
		const languages = query.includes("languages(");
		expect(authorization).toBe(
			`${languages ? "token" : "bearer"} request-token`,
		);
		return Response.json({
			data: {
				user: {
					login: "alice",
					repositories: {
						nodes: languages
							? []
							: [{ name: "public", stargazers: { totalCount: 1 } }],
						pageInfo: { hasNextPage: !variables.after, endCursor: "next-page" },
					},
				},
			},
		});
	});
	vi.stubGlobal("fetch", upstream);

	const stats = await fetchStats(
		"alice",
		true,
		[],
		false,
		false,
		false,
		undefined,
		"request-token",
	);
	expect(stats.totalStars).toBe(2);
	expect(stats.totalCommits).toBe(42);
	await expect(
		fetchTopLanguages("alice", [], 1, 0, "request-token"),
	).resolves.toEqual({});
	expect(upstream).toHaveBeenCalledTimes(4);
});
