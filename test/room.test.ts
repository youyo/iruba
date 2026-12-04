import {
	env,
	evictDurableObject,
	runDurableObjectAlarm,
	runInDurableObject,
} from "cloudflare:test";
import { expect, it } from "vite-plus/test";
import { workspaceName, retention } from "../src/protocol";
import type { Env } from "../src/types";
import worker from "../src/index";

const bindings = env as Env;
const fixture = async () => {
	const stub = bindings.ROOMS.getByName(crypto.randomUUID());
	await stub.create("actor", "first");
	const joined = await stub.execute("actor", "first", "join", { name: "Fixture" }, "agent");
	const participant_id = joined.participant_id!;
	return {
		stub,
		participant_id,
		send: (text: string, request_id: string) =>
			stub.execute("actor", "first", "post", { participant_id, text, request_id }, "agent"),
	};
};

it("eviction 後も正規ログ・再送・表示名を保持し、同じIDの別内容を拒否", async () => {
	const { stub, send, participant_id } = await fixture();
	const [first, retry] = await Promise.all([send("共有投稿", "once"), send("共有投稿", "once")]);
	expect(retry).toEqual(first);
	await evictDurableObject(stub);
	expect(await send("共有投稿", "once")).toEqual(first);
	expect((await send("違う内容", "once")).status).toBe("error");
	const read = await stub.execute("other", "first", "read", {}, "human");
	expect(read.events).toHaveLength(1);
	expect(read.events[0]).toMatchObject({
		seat: { id: participant_id, label: "Fixture", kind: "agent" },
		data: { text: "共有投稿" },
	});
	expect(
		(
			await stub.execute(
				"other",
				"first",
				"post",
				{ participant_id, text: "偽装", request_id: "forged" },
				"agent",
			)
		).status,
	).toBe("error");
	expect(
		(
			await stub.execute(
				"actor",
				"first",
				"post",
				{ participant_id, text: "偽装", request_id: "forged" },
				"human",
			)
		).status,
	).toBe("error");
});

it("最後の新規投稿だけが7日を延長し、alarm でログ・参加者・再送情報を一緒に削除する", async () => {
	const { stub, send, participant_id } = await fixture();
	const before = (await stub.list()).rooms[0];
	expect(before.expires_at - before.created_at).toBe(retention);
	await runInDurableObject(stub, (_instance, state) =>
		state.storage.sql.exec(
			"UPDATE rooms_v2 SET expires_at=? WHERE room='first'",
			Date.now() + 60_000,
		),
	);
	const narrowed = (await stub.list()).rooms[0].expires_at;
	await stub.execute("actor", "first", "join", { name: "Fixture", participant_id }, "agent");
	await stub.execute("actor", "first", "read", {}, "agent");
	expect(
		(await stub.execute("actor", "first", "wait", { participant_id }, "agent", Date.now() + 10))
			.status,
	).toBe("error");
	expect((await stub.list()).rooms[0].expires_at).toBe(narrowed);
	const posted = await send("残す", "once");
	const after = (await stub.list()).rooms[0].expires_at;
	expect(after).toBe(Date.parse(posted.event!.at) + retention);
	await new Promise((r) => setTimeout(r, 20));
	await send("残す", "once");
	expect((await stub.list()).rooms[0].expires_at).toBe(after);
	await stub.create("actor", "survivor");
	await runInDurableObject(stub, async (_instance, state) => {
		state.storage.sql.exec("UPDATE rooms_v2 SET expires_at=? WHERE room='first'", Date.now() - 1);
		expect(await state.storage.getAlarm()).not.toBeNull();
	});
	expect(await runDurableObjectAlarm(stub)).toBe(true);
	expect((await stub.list()).rooms.map(({ room }) => room)).toEqual(["survivor"]);
	await runInDurableObject(stub, async (_instance, state) => {
		for (const table of ["posts_v2", "members_v2", "receipts_v2", "rates_v2"])
			expect(state.storage.sql.exec(`SELECT * FROM ${table}`).toArray()).toHaveLength(
				0 + Number(table === "rates_v2"),
			);
		expect(await state.storage.getAlarm()).not.toBeNull();
	});
	expect((await stub.execute("actor", "first", "read", {}, "agent")).status).toBe("not_found");
	await stub.create("actor", "first");
	expect((await stub.execute("actor", "first", "read", {}, "agent")).events).toEqual([]);
	expect((await send("旧参加ID", "stale")).status).toBe("error");
});

it("100件でページを分け、別部屋へ混ぜない", async () => {
	const { stub, send } = await fixture();
	for (let index = 0; index < 105; index++) await send(String(index), String(index));
	const first = await stub.execute("actor", "first", "read", {}, "agent");
	expect(first.events).toHaveLength(100);
	expect(first.has_more).toBe(true);
	const tail = await stub.execute("actor", "first", "read", { after_seq: first.cursor }, "agent");
	expect(tail.events.map(({ seq }) => seq)).toEqual([101, 102, 103, 104, 105]);
	await stub.create("actor", "second");
	expect((await stub.execute("actor", "second", "read", {}, "agent")).events).toEqual([]);
});

it("Worker の WS は origin を確認し、hibernation 後も通知する", async () => {
	const stub = bindings.ROOMS.getByName(workspaceName);
	await stub.create("fixture-owner", "fixture-ws");
	const joined = await stub.execute(
		"fixture-owner",
		"fixture-ws",
		"join",
		{ name: "Fixture" },
		"human",
	);
	const local = { ...bindings, LOCAL_MODE: "true" };
	const url = "http://127.0.0.1/api/rooms/fixture-ws/ws";
	const headers = {
		Upgrade: "websocket",
		Origin: "http://127.0.0.1",
		"Sec-WebSocket-Protocol": "iruba",
	};
	expect(
		(
			await worker.fetch(
				new Request(url, { headers: { ...headers, Origin: "https://other.example.test" } }),
				local,
			)
		).status,
	).toBe(403);
	const response = await worker.fetch(new Request(url, { headers }), local);
	expect(response.status).toBe(101);
	const socket = response.webSocket!;
	socket.accept();
	await new Promise((resolve) => socket.addEventListener("message", resolve, { once: true }));
	await evictDurableObject(stub);
	const hint = new Promise<MessageEvent>((resolve) =>
		socket.addEventListener("message", resolve, { once: true }),
	);
	await stub.execute(
		"fixture-owner",
		"fixture-ws",
		"post",
		{ participant_id: joined.participant_id, text: "本文", request_id: "ws" },
		"human",
	);
	expect(JSON.parse(String((await hint).data))).toEqual({ seq: 1 });
	socket.close();
});
