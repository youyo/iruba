import { env, evictDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vite-plus/test";
import { developmentSeats } from "../src/fixtures";
import type { Env, Seat } from "../src/types";
import worker from "../src/index";

const bindings = env as Env;
const human = developmentSeats[0] as Seat;
const agent = developmentSeats[1] as Seat;

describe("部屋の正規ログ", () => {
	it("eviction 後も SQLite のログ・再送記録・claim を保持する", async () => {
		const room = bindings.ROOMS.getByName(crypto.randomUUID());
		await room.execute(human, "join", {});
		await room.execute(agent, "join", {});
		const input = { text: "永続タスク", request_id: "persistent-task" };
		const task = await room.execute(human, "create_task", input);
		await room.execute(agent, "claim_task", {
			task_seq: task.event!.seq,
			request_id: "persistent-claim",
		});
		await evictDurableObject(room);
		expect(await room.execute(human, "create_task", input)).toEqual(task);
		expect(
			(
				await room.execute(human, "claim_task", {
					task_seq: task.event!.seq,
					request_id: "after-eviction",
				})
			).claimed,
		).toBe(false);
		expect((await room.execute(agent, "read", {})).events.map((event) => event.type)).toEqual([
			"join",
			"join",
			"task",
			"claim",
		]);
	});

	it("Worker の WS 入口で origin・座席を検証し、hibernation 後に更新通知を届ける", async () => {
		const room = bindings.ROOMS.getByName("workroom");
		await room.execute(human, "join", {});
		const headers = {
			Upgrade: "websocket",
			Origin: "http://127.0.0.1",
			"Sec-WebSocket-Protocol": "iruba, seat.fixture-human-key",
		};
		const local = { ...bindings, LOCAL_MODE: "true" };
		const url = "http://127.0.0.1/api/rooms/workroom/ws";
		expect(
			(
				await worker.fetch(
					new Request(url, { headers: { ...headers, Origin: "https://foreign.example.test" } }),
					local,
				)
			).status,
		).toBe(403);
		expect(
			(
				await worker.fetch(
					new Request(url, {
						headers: { ...headers, "Sec-WebSocket-Protocol": "iruba, seat.invalid-key" },
					}),
					local,
				)
			).status,
		).toBe(403);
		const response = await worker.fetch(new Request(url, { headers }), local);
		expect(response.status).toBe(101);
		const socket = response.webSocket!;
		socket.accept();
		await new Promise((resolve) => socket.addEventListener("message", resolve, { once: true }));
		await evictDurableObject(room);
		const hint = new Promise<MessageEvent>((resolve) =>
			socket.addEventListener("message", resolve, { once: true }),
		);
		await room.execute(human, "post", {
			text: "本文は HTTP で取得",
			request_id: "ws-after-eviction",
		});
		expect(JSON.parse(String((await hint).data))).toEqual({ seq: 2 });
		socket.close();
	});
	it("ページ境界を越えて順序を保ち、毎分の要求数を制限する", async () => {
		const room = bindings.ROOMS.getByName(crypto.randomUUID());
		await room.execute(human, "join", {});
		for (let index = 0; index < 105; index++)
			await room.execute(human, "post", { text: String(index), request_id: `page-${index}` });
		const first = await room.execute(human, "read", {});
		const next = await room.execute(human, "read", { after_seq: first.cursor });
		expect(first.events).toHaveLength(100);
		expect(first.has_more).toBe(true);
		expect(next.events.map((event) => event.seq)).toEqual([101, 102, 103, 104, 105, 106]);
		let last;
		for (let index = 0; index < 15; index++) last = await room.execute(human, "read", {});
		expect(last?.status).toBe("error");
	});
	it("二者が全投稿を読み、再送を一度にし、タスクを一度だけ claim する", async () => {
		const room = bindings.ROOMS.getByName(crypto.randomUUID());
		await room.execute(human, "join", {});
		await room.execute(agent, "join", {});
		const posted = await room.execute(human, "post", {
			text: "確認してください",
			mentions: [],
			request_id: "fixture-message",
		});
		const retried = await room.execute(human, "post", {
			text: "確認してください",
			mentions: [],
			request_id: "fixture-message",
		});
		expect(retried).toEqual(posted);
		expect(
			(await room.execute(human, "post", { text: "変更", request_id: "fixture-message" })).status,
		).toBe("error");
		const replay = await room.execute(agent, "read", { after_seq: 0 });
		expect(replay.events.map((event: { seq: number }) => event.seq)).toEqual([1, 2, 3]);
		expect(replay.events[2].data.text).toBe("確認してください");
		const task = await room.execute(human, "create_task", {
			text: "調査",
			request_id: "fixture-task",
		});
		const claims = await Promise.all([
			room.execute(human, "claim_task", { task_seq: task.event!.seq, request_id: "claim-human" }),
			room.execute(agent, "claim_task", { task_seq: task.event!.seq, request_id: "claim-agent" }),
		]);
		expect(claims.filter((result) => result.claimed)).toHaveLength(1);
		const tail = await room.execute(agent, "read", { after_seq: 3 });
		expect(tail.events.map((event: { type: string }) => event.type)).toEqual(["task", "claim"]);
	});

	it("人だけが leader を任命・交代し、部屋を分離する", async () => {
		const first = bindings.ROOMS.getByName(crypto.randomUUID());
		const second = bindings.ROOMS.getByName(crypto.randomUUID());
		await first.execute(human, "join", {});
		await first.execute(agent, "join", {});
		expect(
			(await first.execute(agent, "appoint_leader", { seat_id: human.id, request_id: "bad" }))
				.status,
		).toBe("error");
		await first.execute(human, "appoint_leader", { seat_id: agent.id, request_id: "leader" });
		expect((await first.execute(human, "read", {})).leader).toBe(agent.id);
		expect((await second.execute(agent, "join", {})).status).toBe("error");
	});
});
