import type { VercelRequest, VercelResponse } from "@vercel/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import { computeEtag } from "../../lib/cache.js";
import { headerValue, makeReq, makeRes } from "../_testShim";

describe("Trophy handler always-200 + ETag on If-None-Match", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.doUnmock("../../lib/tokens.js");
	});

	it("sends full SVG body with ETag set when client If-None-Match matches", async () => {
		const cachedBody = "<svg>CACHED</svg>";
		const etag = `"${computeEtag(cachedBody)}"`;
		vi.resetModules();
		const selectPat = vi.fn();
		vi.doMock("../../lib/tokens.js", async (importOriginal) => ({
			...(await importOriginal<typeof import("../../lib/tokens.js")>()),
			getGithubPATWithKeyForServiceAsync: selectPat,
		}));
		vi.stubEnv("RENDER_CACHE", "1");
		const url = "/api/trophy?username=testuser&theme=flat";
		const { renderCacheKey, setCachedRender } = await import(
			"../../lib/render-cache.js"
		);
		await setCachedRender(
			"trophy",
			renderCacheKey(new URL(url, "http://localhost")),
			cachedBody,
			60,
		);
		const trophy = (await import("../../api/trophy.js")).default;
		const req = makeReq(url, {
			"if-none-match": etag,
		});
		const res = makeRes();
		await trophy(
			req as unknown as VercelRequest,
			res as unknown as VercelResponse,
		);

		// Never a bare 304-empty: the full SVG body is sent and an ETag is set.
		expect(res.status).toHaveBeenCalledWith(200);
		expect(res.send).toHaveBeenCalledWith(cachedBody);
		expect(headerValue(res, "ETag")).toBe(etag);
		expect(headerValue(res, "X-Cache-Status")).toBe("hit");
		expect(selectPat).not.toHaveBeenCalled();
	});
});
