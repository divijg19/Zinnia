import type { VercelRequest, VercelResponse } from "@vercel/node";
import { afterEach, expect, it, vi } from "vitest";
import { restoreMocks } from "../_mockHelpers";
import { headerValue, makeReq, makeRes } from "../_testShim";

afterEach(() => {
	vi.doUnmock("../../trophy/src/renderer.js");
	restoreMocks();
});

it("uses only the compiled live renderer and sends the SVG once", async () => {
	vi.resetModules();
	const svg = "<svg>TROPHY-CARD</svg>";
	const renderLocalTrophy = vi.fn(async () => svg);
	const legacyHandler = vi.fn();
	const importByPath = vi.fn(async () => ({
		renderLocalTrophy,
		default: legacyHandler,
	}));
	vi.doMock("../../lib/loader/index.js", () => ({ importByPath }));

	const { default: handler } = await import("../../api/trophy.js");
	const res = makeRes();
	await handler(
		makeReq(
			"/api/trophy?user=testuser&cols=4&column=2&rows=1&rank=S&title=-Followers&margin-w=5&no-frame=true",
		) as unknown as VercelRequest,
		res as unknown as VercelResponse,
	);

	expect(importByPath).toHaveBeenCalledExactlyOnceWith(
		expect.stringMatching(/api[/\\]_build[/\\]trophy[/\\]renderer\.js$/),
	);
	expect(legacyHandler).not.toHaveBeenCalled();
	expect(renderLocalTrophy).toHaveBeenCalledOnce();
	const [username, , params] = renderLocalTrophy.mock.calls[0] as unknown as [
		string,
		string,
		URLSearchParams,
	];
	expect(username).toBe("testuser");
	expect(Object.fromEntries(params)).toMatchObject({
		columns: "4",
		column: "2",
		row: "1",
		rank: "S",
		title: "-Followers",
		"margin-w": "5",
		"no-frame": "true",
	});
	expect(res.status).toHaveBeenCalledWith(200);
	expect(res.send).toHaveBeenCalledExactlyOnceWith(svg);
	expect(headerValue(res, "etag")).toMatch(/^".+"$/);
});

it("keeps the standalone no-token preview and live error response", async () => {
	vi.resetModules();
	const renderLocalTrophy = vi.fn(async () => {
		throw new Error("upstream unavailable");
	});
	const renderTrophySVG = vi.fn(() => "<svg>PREVIEW</svg>");
	vi.doMock("../../trophy/src/renderer.js", () => ({
		renderLocalTrophy,
		renderTrophySVG,
	}));
	const { handleWeb } = await import("../../trophy/api/index.js");

	const preview = await handleWeb(
		new Request(
			"https://example.test/api/trophy?username=testuser&token=&columns=2",
		),
	);
	expect(await preview.text()).toBe("<svg>PREVIEW</svg>");
	expect(renderTrophySVG).toHaveBeenCalledWith(
		expect.objectContaining({ username: "testuser", columns: 2 }),
	);
	expect(renderLocalTrophy).not.toHaveBeenCalled();

	const live = await handleWeb(
		new Request(
			"https://example.test/api/trophy?username=testuser&token=fixture",
		),
	);
	expect(live.status).toBe(200);
	expect(await live.text()).toContain("trophy: local render failed");
	expect(renderLocalTrophy).toHaveBeenCalledOnce();
	expect(renderTrophySVG).toHaveBeenCalledOnce();
});
