import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll } from "vitest";

// Make test-mode detection deterministic for loader and helpers
process.env.VITEST = "1";

// Never load a developer's `.env` into the suite. Token counts and rotation
// budgets have to be deterministic, and the file is read by `lib/env.ts` and
// by the stats fetcher through the Node builtin. (Bun loads `.env` on its
// own at startup; Node only when it is told to, which is what this stops.)
process.loadEnvFile = () => {};

// Bun can also pass .env.local values to Vitest before this setup runs.
// Redis tests supply their own endpoint fixtures after setup.
const kvPrefix = process.env.UPSTASH_PREFIX?.trim().toUpperCase();
for (const key of Object.keys(process.env)) {
	const name = key.toUpperCase();
	if (
		/^(?:KV_|UPSTASH_|ZINNIA_(?:KV_|REST_)|REDIS_(?:URL|PROVIDER)$)/.test(
			name,
		) ||
		(kvPrefix && name.startsWith(`${kvPrefix}_`))
	) {
		delete process.env[key];
	}
}

// The render cache (lib/render-cache.ts) keeps renders in process memory and KV,
// which would make a route test serve an earlier case's SVG instead of exercising
// the fetch it means to assert on. Off by default across the suite; the tests
// that cover caching opt back in and drive it explicitly.
process.env.RENDER_CACHE = "0";

// Ensure any test-injected renderer fallback is cleared before tests run
try {
	delete (globalThis as any).__STREAK_TEST_RENDERER;
} catch {}

// Use a per-worker cache directory to avoid cross-worker races. Tests run in
// multiple workers and all share the repository `cache/` location by default.
const workerTrophy = path.join(process.cwd(), "cache", `trophy-${process.pid}`);

beforeAll(async () => {
	try {
		// Point the runtime to a worker-scoped cache dir
		process.env.TROPHY_CACHE_DIR = workerTrophy;
		await fs.rm(workerTrophy, { recursive: true, force: true });
	} catch (_e) {
		// ignore
	}
});

afterAll(async () => {
	try {
		await fs.rm(workerTrophy, { recursive: true, force: true });
	} catch (_e) {
		// ignore
	}
});
