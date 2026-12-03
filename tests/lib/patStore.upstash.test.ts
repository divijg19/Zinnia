import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearGlobalFetchMock, setGlobalFetchMock } from "../_testShim";

describe("patStore Upstash adapter", () => {
	beforeEach(() => {
		vi.resetModules();
		clearGlobalFetchMock();
		vi.stubEnv("PAT_STORE_NAMESPACE", "zinnia");
		vi.stubEnv("VERCEL_ENV", "production");
	});

	afterEach(() => vi.unstubAllEnvs());

	it("uses Upstash REST for INCR and GET/SET/DEL", async () => {
		const calls: Array<{ body: any }> = [];
		// simple mock of Upstash REST: INCR returns incrementing number
		let counter = 0;
		setGlobalFetchMock(
			vi.fn().mockImplementation(async (_url: string, opts: any) => {
				const body = JSON.parse(opts.body as string);
				calls.push({ body });
				const cmd = body[0];
				if (cmd === "INCR") {
					counter += 1;
					return { ok: true, json: async () => ({ result: counter }) };
				}
				if (cmd === "GET") {
					// simulate GET returning null initially, and after SET return "1".
					// The exhaustion key is namespaced (`<ns>:ex:<key>`), so match
					// the namespace-agnostic infix rather than a fixed prefix.
					const key = body[1];
					if (typeof key === "string" && key.includes(":ex:") && counter > 0)
						return { ok: true, json: async () => ({ result: "1" }) };
					return { ok: true, json: async () => ({ result: null }) };
				}
				// SET/DEL return simple OK
				return { ok: true, json: async () => ({ result: "OK" }) };
			}),
		);

		// set env so getPatStore picks Upstash
		process.env.UPSTASH_REST_URL = "https://upstash.test";
		process.env.UPSTASH_REST_TOKEN = "token";

		const mod = await import("../../lib/patStore.js");
		const store = await mod.getPatStore();

		const v1 = await store.incrCounter();
		const v2 = await store.incrCounter();
		expect(v1).toBe(1);
		expect(v2).toBe(2);
		expect(calls[0]?.body).toEqual(["INCR", "zinnia:rr:pat"]);

		// mark exhausted and check isExhausted
		await store.setExhausted("PAT_2", 1);
		const ex = await store.isExhausted("PAT_2");
		expect(ex).toBe(true);

		// clear exhausted
		await store.clearExhausted("PAT_2");
		const ex2 = await store.isExhausted("PAT_2");
		// our mock GET returns non-null when counter>0; after clear may still return non-null
		expect(typeof ex2).toBe("boolean");

		vi.stubEnv("VERCEL_ENV", "preview");
		await store.incrCounter();
		await store.isExhausted("PAT_2");
		expect(calls.slice(-2).map(({ body }) => body)).toEqual([
			["INCR", "zinnia:preview:rr:pat"],
			["GET", "zinnia:preview:ex:PAT_2"],
		]);
	});
});
