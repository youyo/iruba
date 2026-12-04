import { test, expect } from "@playwright/test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const origin = `http://127.0.0.1:${process.env.IRUBA_E2E_PORT || "4173"}`;
const room = "workroom";
const humanKey = "fixture-human-key";
const agentKey = "fixture-agent-key";

test.beforeEach(async ({ request }) => {
	for (const key of [humanKey, agentKey]) {
		const response = await request.post("/api/rooms/workroom/join", {
			headers: { "X-Iruba-Seat-Key": key },
			data: {},
		});
		expect(response.ok()).toBe(true);
	}
});

test("標準 MCP SDK から二者が参加・投稿・再送・claim できる", async () => {
	const clients = [humanKey, agentKey].map((key) => ({
		key,
		client: new Client({ name: "fixture-client", version: "1.0.0" }),
	}));
	for (const { client } of clients)
		await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", origin)));
	try {
		for (const { client, key } of clients)
			expect(
				(await client.callTool({ name: "join", arguments: { room, seat_key: key } })).isError,
			).not.toBe(true);
		const first = clients[0];
		const second = clients[1];
		const request_id = crypto.randomUUID();
		const input = { room, seat_key: first.key, request_id, text: "SDK の共有投稿", mentions: [] };
		const posted = await first.client.callTool({ name: "post", arguments: input });
		expect(posted.isError).not.toBe(true);
		expect(
			(await first.client.callTool({ name: "post", arguments: input })).structuredContent,
		).toEqual(posted.structuredContent);
		const read = await second.client.callTool({
			name: "read",
			arguments: { room, seat_key: second.key },
		});
		expect(JSON.stringify(read.structuredContent)).toContain("SDK の共有投稿");
		const task = await first.client.callTool({
			name: "create_task",
			arguments: { room, seat_key: first.key, text: "SDK task", request_id: crypto.randomUUID() },
		});
		const task_seq = (task.structuredContent as { event: { seq: number } }).event.seq;
		const claims = await Promise.all(
			clients.map(
				async ({ client, key }) =>
					(
						await client.callTool({
							name: "claim_task",
							arguments: { room, seat_key: key, task_seq, request_id: crypto.randomUUID() },
						})
					).structuredContent as { claimed: boolean },
			),
		);
		expect(claims.filter((result) => result.claimed)).toHaveLength(1);
	} finally {
		for (const { client } of clients) await client.close();
	}
});

test("ブラウザーと MCP が同じログを使い、全投稿・再接続・一度だけの claim を確認する", async ({
	page,
	request,
}) => {
	await page.goto("/");
	await page.getByLabel("座席キー").fill(humanKey);
	await page.getByRole("button", { name: "接続する", exact: true }).click();
	await expect(page.getByRole("heading", { name: "workroom", exact: true })).toBeVisible();
	const client = new Client({ name: "fixture-client", version: "1.0.0" });
	await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", origin)));
	try {
		const tools = await client.listTools();
		expect(tools.tools.map((tool) => tool.name)).toContain("wait_for_messages");
		const args = { room, seat_key: agentKey };
		const join = await client.callTool({ name: "join", arguments: { ...args, after_seq: 0 } });
		expect(join.isError).not.toBe(true);
		await page.getByLabel("メッセージ").fill("全員で確認しましょう");
		await page.getByRole("button", { name: "投稿する", exact: true }).click();
		await expect(page.getByText("全員で確認しましょう", { exact: true })).toBeVisible();
		const read = await client.callTool({ name: "read", arguments: { ...args, after_seq: 0 } });
		const history = read.structuredContent as {
			events: { data: { text?: string }; seq: number }[];
			cursor: number;
		};
		expect(history.events.some((event) => event.data.text === "全員で確認しましょう")).toBe(true);
		const postArgs = {
			...args,
			text: "自発的に調べます",
			request_id: "fixture-agent-message",
			mentions: [],
		};
		const post = await client.callTool({ name: "post", arguments: postArgs });
		const retry = await client.callTool({ name: "post", arguments: postArgs });
		expect(retry.structuredContent).toEqual(post.structuredContent);
		await expect(page.getByText("自発的に調べます", { exact: true })).toBeVisible();
		const task = await client.callTool({
			name: "create_task",
			arguments: { ...args, text: "資料の確認", request_id: "fixture-task" },
		});
		const taskSeq = (task.structuredContent as { event: { seq: number } }).event.seq;
		const claims = await Promise.all(
			[agentKey, humanKey].map((seat_key) =>
				request
					.post(`/api/rooms/${room}/claim_task`, {
						headers: { "X-Iruba-Seat-Key": seat_key },
						data: { task_seq: taskSeq, request_id: `claim-${seat_key}` },
					})
					.then((response) => response.json()),
			),
		);
		expect(claims.filter((result) => result.claimed)).toHaveLength(1);
		const denied = await client.callTool({
			name: "appoint_leader",
			arguments: { ...args, seat_id: "agent", request_id: "forged-human" },
		});
		expect(denied.isError).toBe(true);
		await page.getByLabel("leader", { exact: true }).selectOption("agent");
		await page.getByRole("button", { name: "leader を任命", exact: true }).click();
		await expect(page.getByTestId("leader-status")).toContainText("協力エージェント");
		const replay = await client.callTool({
			name: "join",
			arguments: { ...args, after_seq: history.cursor },
		});
		expect(
			(replay.structuredContent as { events: { seq: number }[] }).events.every(
				(event) => event.seq > history.cursor,
			),
		).toBe(true);
		await page.reload();
		await page.getByLabel("座席キー").fill(humanKey);
		await page.getByRole("button", { name: "接続する", exact: true }).click();
		await expect(page.getByText("自発的に調べます", { exact: true })).toHaveCount(1);
		await page.screenshot({ path: "test-results/room-desktop.png", fullPage: true });
		await page.setViewportSize({ width: 390, height: 844 });
		await expect(page.getByLabel("メッセージ")).toBeVisible();
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
			true,
		);
		await page.screenshot({ path: "test-results/room-mobile.png", fullPage: true });
		await page.getByRole("button", { name: "接続を終了", exact: true }).click();
		await expect(page.getByRole("button", { name: "接続する", exact: true })).toBeVisible();
	} finally {
		await client.close();
	}
});

test("HTTP 認証・部屋 ACL・偽装・origin・サイズを拒否する", async ({ request }) => {
	const call = (key: string, path: string, data: unknown, extra: Record<string, string> = {}) =>
		request.post(path, { headers: { "X-Iruba-Seat-Key": key, ...extra }, data });
	expect((await call("invalid-key", "/api/rooms/workroom/read", {})).status()).toBe(403);
	expect((await call(agentKey, "/api/rooms/other-room/read", {})).status()).toBe(403);
	expect(
		(
			await call(agentKey, "/api/rooms/workroom/post", {
				text: "偽装",
				request_id: "forged",
				seat: "human",
			})
		).status(),
	).toBe(403);
	expect(
		(
			await call(
				humanKey,
				"/api/rooms/workroom/post",
				{ text: "x", request_id: "cross" },
				{ Origin: "https://other.example.test" },
			)
		).status(),
	).toBe(403);
	expect(
		(
			await call(humanKey, "/api/rooms/workroom/post", {
				text: "x".repeat(30_000),
				request_id: "large",
			})
		).status(),
	).toBe(403);
	const ws = await request.get("/api/rooms/workroom/ws", {
		headers: { "X-Iruba-Seat-Key": humanKey },
	});
	expect(ws.status()).toBe(403);
});

test("待機の即時応答・上限・明示停止・55秒 idle を HTTP 入口で確認する", async ({ request }) => {
	const call = async (action: string, data: unknown) => {
		const response = await request.post(`/api/rooms/workroom/${action}`, {
			headers: { "X-Iruba-Seat-Key": agentKey },
			data,
			timeout: 60_000,
		});
		return { response, body: await response.json() };
	};
	const immediate = await call("wait_for_messages", { after_seq: 0, wait_id: "immediate" });
	expect(immediate.body.status).toBe("messages");
	const tail = await call("read", { after_seq: 0 });
	const waits = ["stop-first", "stop-second"].map((wait_id) =>
		call("wait_for_messages", { after_seq: tail.body.cursor, wait_id }),
	);
	expect((await Promise.race(waits)).response.status()).toBe(403);
	await call("cancel_wait", { wait_id: "stop-first" });
	await call("cancel_wait", { wait_id: "stop-second" });
	const stopped = await Promise.all(waits);
	expect(
		stopped
			.map((result) => String(result.body.status))
			.sort((left, right) => left.localeCompare(right)),
	).toEqual(["cancelled", "error"]);
	const start = Date.now();
	const idle = await call("wait_for_messages", { after_seq: tail.body.cursor, wait_id: "idle" });
	expect(idle.body.status).toBe("idle");
	expect(Date.now() - start).toBeGreaterThanOrEqual(54_500);
	expect(Date.now() - start).toBeLessThan(59_500);
});
