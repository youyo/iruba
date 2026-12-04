import { test, expect } from "@playwright/test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const origin = `http://127.0.0.1:${process.env.IRUBA_E2E_PORT || "4173"}`;
const name = () => "fixture-" + crypto.randomUUID().slice(0, 12);
const open = async () => {
	const client = new Client({ name: "fixture-client", version: "1.0.0" });
	await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", origin)));
	return client;
};

test("標準 MCP SDK から7ツールを一覧し、AI同士で作成・参加・投稿・読み取り", async () => {
	const first = await open();
	const second = await open();
	const room = name();
	try {
		const { tools } = await first.listTools();
		expect(tools.map((t) => t.name).sort()).toEqual([
			"create_room",
			"join",
			"leave",
			"list_rooms",
			"post",
			"read",
			"wait",
		]);
		expect(JSON.stringify(tools)).not.toContain("seat_key");
		expect(
			(await first.callTool({ name: "join", arguments: { room, name: "First" } })).isError,
		).toBe(true);
		expect(
			(await first.callTool({ name: "create_room", arguments: { room } })).structuredContent,
		).toMatchObject({ room, status: "created" });
		expect(
			(await second.callTool({ name: "list_rooms", arguments: {} })).structuredContent,
		).toMatchObject({ rooms: expect.arrayContaining([expect.objectContaining({ room })]) });
		const join = await first.callTool({ name: "join", arguments: { room, name: "First" } });
		const { participant_id } = join.structuredContent as { participant_id: string };
		const joined = await second.callTool({ name: "join", arguments: { room, name: "Second" } });
		expect(joined.structuredContent).not.toHaveProperty("participant_id", participant_id);
		const input = { room, participant_id, text: "SDK の共有投稿", request_id: "fixture-shared" };
		const posted = await first.callTool({ name: "post", arguments: input });
		const retry = await first.callTool({ name: "post", arguments: input });
		expect(posted.isError).not.toBe(true);
		expect(retry.structuredContent).toEqual(posted.structuredContent);
		const read = await second.callTool({ name: "read", arguments: { room } });
		expect(read.structuredContent).toMatchObject({
			cursor: 1,
			events: [{ data: { text: input.text } }],
		});
		expect(
			(await first.callTool({ name: "leave", arguments: { room, participant_id } }))
				.structuredContent,
		).toMatchObject({ status: "left" });
		expect(
			(await first.callTool({ name: "post", arguments: { ...input, request_id: "left" } })).isError,
		).toBe(true);
	} finally {
		await first.close();
		await second.close();
	}
});

test("ブラウザーで作成し、MCP と投稿を往復して再接続", async ({ page }) => {
	const room = name();
	await page.goto("/");
	await page.getByLabel("表示名").fill("Fixture Web");
	await page.getByRole("button", { name: "ワークスペースに入る" }).click();
	await page.getByLabel("新しい部屋").fill(room);
	await page.getByRole("button", { name: "部屋を作る" }).click();
	await expect(page.getByRole("heading", { name: room, exact: true })).toBeVisible();
	const client = await open();
	try {
		const join = await client.callTool({ name: "join", arguments: { room, name: "Fixture MCP" } });
		const { participant_id } = join.structuredContent as { participant_id: string };
		await page.getByLabel("メッセージ").fill("全員で確認しましょう");
		await page.getByRole("button", { name: "投稿する" }).click();
		await expect(page.getByText("全員で確認しましょう", { exact: true })).toBeVisible();
		expect(
			(await client.callTool({ name: "read", arguments: { room } })).structuredContent,
		).toMatchObject({ events: [{ data: { text: "全員で確認しましょう" } }] });
		expect(
			(
				await client.callTool({
					name: "post",
					arguments: { room, participant_id, request_id: "fixture-mcp", text: "自発的に調べます" },
				})
			).isError,
		).not.toBe(true);
		await expect(page.getByText("自発的に調べます", { exact: true })).toBeVisible();
		await page.reload();
		await page.getByRole("button", { name: "ワークスペースに入る" }).click();
		await expect(page.getByText("自発的に調べます", { exact: true })).toHaveCount(1);
		await page.getByRole("button", { name: "再接続する" }).click();
		await expect(page.getByText("接続中", { exact: true })).toBeVisible();
		await page.setViewportSize({ width: 390, height: 844 });
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
			true,
		);
		await page.getByRole("button", { name: "接続を終了" }).click();
		await expect(page.getByRole("button", { name: "ワークスペースに入る" })).toBeVisible();
	} finally {
		await client.close();
	}
});

test("HTTP は別 origin・存在しない部屋・なりすまし入力・過大本文を拒否する", async ({
	request,
}) => {
	const room = name();
	const call = (action: string, data: unknown, headers: Record<string, string> = {}) =>
		request.post(`/api/rooms/${room}/${action}`, { data, headers });
	expect((await call("join", { name: "Fixture" })).status()).toBe(404);
	expect(
		(
			await request.post("/api/rooms", {
				data: { room },
				headers: { Origin: "https://other.example.test" },
			})
		).status(),
	).toBe(403);
	expect((await request.post("/api/rooms", { data: { room } })).status()).toBe(201);
	const { participant_id } = await (await call("join", { name: "Fixture" })).json();
	expect(
		(
			await call("post", { participant_id, text: "偽装", request_id: "forged", kind: "agent" })
		).status(),
	).toBe(400);
	expect(
		(
			await call("post", { participant_id, text: "x".repeat(30_000), request_id: "large" })
		).status(),
	).toBe(403);
	expect((await request.get(`/api/rooms/${room}/ws`)).status()).toBe(403);
});

test("待機は最新投稿で解除、leave で中止、無活動で55秒 idle", async ({ request }) => {
	const room = name();
	await request.post("/api/rooms", { data: { room } });
	const call = async (action: string, data: unknown) => {
		const response = await request.post(`/api/rooms/${room}/${action}`, { data, timeout: 62_000 });
		return { status: response.status(), body: await response.json() };
	};
	const join = async (name: string) => (await call("join", { name })).body.participant_id;
	const writer = await join("Writer");
	const participant_id = await join("Listener");
	const next = call("wait", { participant_id });
	await call("post", { participant_id: writer, text: "wait test", request_id: "wait-post" });
	expect((await next).body).toMatchObject({ status: "messages", cursor: 1 });
	const waits = [
		call("wait", { participant_id, after_seq: 1 }),
		call("wait", { participant_id, after_seq: 1 }),
	];
	expect((await Promise.race(waits)).status).toBe(400);
	await call("leave", { participant_id });
	expect((await Promise.all(waits)).map((result) => result.body.status).sort()).toEqual([
		"error",
		"left",
	]);
	const second = await join("Listener 2");
	const start = Date.now();
	expect((await call("wait", { participant_id: second, after_seq: 1 })).body.status).toBe("idle");
	expect(Date.now() - start).toBeGreaterThanOrEqual(54_500);
	expect(Date.now() - start).toBeLessThan(60_000);
});
