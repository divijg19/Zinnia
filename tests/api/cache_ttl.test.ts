import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getCacheAdapterForService } from "../../lib/canonical/http_cache.js";

describe("getCacheAdapterForService TTL enforcement (runtime shim)", () => {
	let cacheDir: string;

	beforeEach(() => {
		delete process.env.UPSTASH_KV_REST_API_URL;
		delete process.env.UPSTASH_KV_REST_API_TOKEN;
		cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "streak-ttl-test-"));
		process.env.STREAK_CACHE_DIR = cacheDir;
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
		delete process.env.STREAK_CACHE_DIR;
		fs.rmSync(cacheDir, { recursive: true, force: true });
	});

	it("serves a cached entry while it is within its TTL", async () => {
		const cache = getCacheAdapterForService("streak");
		await cache.set("streak:local:ttl:1", "<svg>fresh</svg>", 3600);

		expect(await cache.get("streak:local:ttl:1")).toBe("<svg>fresh</svg>");
	});

	it("treats an expired cached entry as a miss", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const cache = getCacheAdapterForService("streak");
		const key = "streak:local:ttl:2";
		await cache.set(key, "<svg>stale</svg>", 1);

		vi.setSystemTime(Date.now() + 1001);

		expect(await cache.get(key)).toBeNull();
	});

	it("keeps the prior body and TTL when publishing a replacement fails", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const cache = getCacheAdapterForService("streak");
		const key = "streak:local:interrupted-write";
		await cache.set(key, "<svg>prior</svg>", 1);
		const files = fs.readdirSync(cacheDir);
		expect(files).toHaveLength(1);

		const rename = vi
			.spyOn(fsPromises, "rename")
			.mockRejectedValueOnce(new Error("interrupted"));
		await cache.set(key, "<svg>replacement</svg>", 3600);
		expect(rename).toHaveBeenCalledOnce();
		expect(fs.readdirSync(cacheDir)).toEqual(files);
		expect(await cache.get(key)).toBe("<svg>prior</svg>");
		vi.setSystemTime(Date.now() + 1001);
		expect(await cache.get(key)).toBeNull();
	});

	it("respects an entry written without a TTL as a permanent cache entry", async () => {
		const cache = getCacheAdapterForService("streak");
		await cache.set("streak:local:ttl:3", "<svg>no-ttl</svg>");

		expect(await cache.get("streak:local:ttl:3")).toBe("<svg>no-ttl</svg>");
	});
});
