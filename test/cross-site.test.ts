import { env } from "cloudflare:test";
import { beforeEach, expect, it } from "vite-plus/test";
import worker from "../src/index";
import type { Env } from "../src/types";

// テスト環境には静的アセットがバインドされないため、ASSETS 境界を差し替えて到達を確かめる
const assetRequests: string[] = [];
// ROOMS も差し替え、API / MCP の処理（Durable Object の呼び出し）に届いたかを記録する
const roomCalls: string[] = [];
const rooms = {
	getByName: () =>
		new Proxy(
			{},
			{
				get: (_, property) =>
					property === "then"
						? undefined
						: (...args: unknown[]) => {
								roomCalls.push(String(property));
								throw new Error("Durable Object に届いた: " + String(property) + args.length);
							},
			},
		),
} as unknown as Env["ROOMS"];
const local = {
	...(env as Env),
	LOCAL_MODE: "true",
	ROOMS: rooms,
	ASSETS: {
		fetch: async (request: Request) => {
			assetRequests.push(request.method + " " + new URL(request.url).pathname);
			return new Response(request.method === "HEAD" ? null : "<!doctype html><title>stub</title>", {
				headers: { "Content-Type": "text/html; charset=utf-8" },
			});
		},
	} as unknown as Fetcher,
};
const navigation = { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" };
const call = (path: string, init: RequestInit = {}, headers: Record<string, string> = {}) =>
	worker.fetch(
		new Request("http://127.0.0.1" + path, {
			...init,
			headers: {
				"Sec-Fetch-Site": "cross-site",
				...(init.body ? { "Content-Type": "application/json" } : {}),
				...headers,
			},
		}),
		local,
	);
const json = (data: unknown) => ({ method: "POST", body: JSON.stringify(data) });

const untouched = () => {
	expect(assetRequests, "ASSETS に届かない").toEqual([]);
	expect(roomCalls, "API / MCP の処理に届かない").toEqual([]);
};

beforeEach(() => {
	assetRequests.length = 0;
	roomCalls.length = 0;
});

it("cross-site の書き込み・API・MCP・WebSocket は、ナビゲーション風のヘッダーがあっても 403", async () => {
	expect((await call("/api/rooms", json({ room: "x" }))).status).toBe(403);
	expect((await call("/api/rooms/x/join", json({ name: "Fixture" }))).status).toBe(403);
	expect((await call("/api/rooms", {}, navigation)).status).toBe(403);
	expect((await call("/mcp", {}, navigation)).status).toBe(403);
	expect((await call("/mcp", json({}), navigation)).status).toBe(403);
	expect(
		(
			await call(
				"/api/rooms/fixture-room/ws",
				{},
				{ ...navigation, Upgrade: "websocket", "Sec-WebSocket-Protocol": "iruba" },
			)
		).status,
	).toBe(403);
	expect((await call("/", { method: "POST", body: "a=b" }, navigation)).status).toBe(403);
	expect((await call("/api/rooms/x/join", json({ name: "Fixture" }), navigation)).status).toBe(403);
	for (const path of ["/mcp", "/api/rooms"])
		expect((await call(path, { method: "HEAD" }, navigation)).status, "HEAD " + path).toBe(403);
	untouched();
});

it("WebSocket upgrade は Origin が一致していても cross-site なら 403（cross-site の検査を単独で縛る）", async () => {
	const response = await call(
		"/api/rooms/fixture-room/ws",
		{},
		{
			...navigation,
			Upgrade: "websocket",
			Origin: "http://127.0.0.1",
			"Sec-WebSocket-Protocol": "iruba",
		},
	);
	expect(response.status).toBe(403);
	untouched();
});

it("cross-site の GET / はナビゲーション（navigate かつ document）以外なら 403", async () => {
	for (const mode of ["no-cors", "cors"])
		for (const dest of ["script", "empty", "image"])
			expect(
				(await call("/", {}, { "Sec-Fetch-Mode": mode, "Sec-Fetch-Dest": dest })).status,
				`${mode}/${dest}`,
			).toBe(403);
	expect(
		(await call("/", {}, { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "iframe" })).status,
	).toBe(403);
	expect((await call("/")).status).toBe(403);
	expect((await call("/", {}, { "Sec-Fetch-Mode": "navigate" })).status, "dest なし").toBe(403);
	expect((await call("/", {}, { "Sec-Fetch-Dest": "document" })).status, "mode なし").toBe(403);
	expect(
		(await call("/", {}, { ...navigation, Upgrade: "websocket" })).status,
		"Upgrade 付き",
	).toBe(403);
	untouched();
});

it("許可されたナビゲーションでも、Origin が別のもの・null なら 403", async () => {
	for (const origin of ["https://other.example.test", "null"])
		for (const method of ["GET", "HEAD"])
			expect((await call("/", { method }, { ...navigation, Origin: origin })).status).toBe(403);
	untouched();
});

it("/API/rooms・//api/rooms・/mcp/ は静的ページ側に回るだけで、API・MCP の処理に届かない", async () => {
	for (const path of ["/API/rooms", "//api/rooms", "/mcp/"]) {
		const response = await call(path, {}, navigation);
		expect([200, 403], path).toContain(response.status);
	}
	expect(roomCalls).toEqual([]);
});

it("cross-site のトップレベルのページ移動（GET / HEAD）は静的ページとして通す", async () => {
	const direct = await worker.fetch(new Request("http://127.0.0.1/"), local);
	expect(direct.status, "Sec-Fetch-Site なしの対照").toBe(200);
	assetRequests.length = 0;
	for (const method of ["GET", "HEAD"]) {
		const response = await call("/", { method }, navigation);
		expect(response.status, method).toBe(200);
		expect(response.headers.get("Content-Type"), method).toContain("text/html");
	}
	expect(assetRequests).toEqual(["GET /", "HEAD /"]);
});
