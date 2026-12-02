import { afterEach, expect, it, vi } from "vitest";
import { markPatExhausted } from "../../lib/tokens";
import { retryer } from "../../stats/src/common/retryer";

const isExhausted = vi.hoisted(() =>
	vi.fn<(key: string) => Promise<boolean>>(),
);
vi.mock("../../lib/patStore", () => ({
	getPatStore: async () => ({ isExhausted }),
}));

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
	isExhausted.mockReset();
});

function configurePool() {
	for (const key of Object.keys(process.env)) {
		if (/^PAT_\d+$/.test(key)) vi.stubEnv(key, undefined);
	}
	vi.stubEnv("PAT_101", "first");
	vi.stubEnv("PAT_103", "second");
	vi.stubEnv("PAT_110", "third");
}

function successfulFetcher() {
	return vi.fn(async (_variables: object, token: string | undefined) => ({
		data: { data: token },
		statusText: "OK",
	}));
}

it("skips locally and remotely exhausted slots in a sparse pool", async () => {
	configurePool();
	vi.useFakeTimers({ now: Date.now() - 60_000 });
	markPatExhausted("PAT_101", 1);
	isExhausted.mockImplementation(async (key) => key === "PAT_103");
	const fetcher = successfulFetcher();
	await retryer(fetcher, {});
	expect(isExhausted).not.toHaveBeenCalledWith("PAT_101");
	expect(fetcher).toHaveBeenCalledExactlyOnceWith({}, "third", 2);
});

it("falls back to local state when a shared lookup stalls and retains completed answers", async () => {
	configurePool();
	vi.useFakeTimers();
	isExhausted.mockImplementation(async (key) => {
		if (key === "PAT_101") return true;
		if (key === "PAT_103") return new Promise(() => {});
		throw new Error("coordination unavailable");
	});
	const fetcher = successfulFetcher();
	const result = retryer(fetcher, {});
	await vi.advanceTimersByTimeAsync(201);
	await expect(result).resolves.toMatchObject({ data: { data: "second" } });
	expect(fetcher).toHaveBeenCalledTimes(1);
});

it("does not fetch when all deployment slots are exhausted", async () => {
	configurePool();
	isExhausted.mockResolvedValue(true);
	const fetcher = successfulFetcher();
	await expect(retryer(fetcher, {})).rejects.toThrow(/rate limiting/i);
	expect(fetcher).not.toHaveBeenCalled();
});

it("uses caller credentials without checking the deployment pool", async () => {
	configurePool();
	const fetcher = successfulFetcher();
	await retryer(fetcher, {}, 0, "caller");
	expect(fetcher).toHaveBeenCalledExactlyOnceWith({}, "caller", 0);
	expect(isExhausted).not.toHaveBeenCalled();
});
