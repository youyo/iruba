import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import type { Env, Event, Result, Seat } from "./types";

const cursorSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0);
const requestId = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const schemas = {
	join: z.object({ after_seq: cursorSchema }).strict(),
	read: z.object({ after_seq: cursorSchema }).strict(),
	post: z
		.object({
			text: z.string().min(1).max(8192),
			mentions: z.array(z.string().max(64)).max(16).default([]),
			request_id: requestId,
		})
		.strict(),
	create_task: z.object({ text: z.string().min(1).max(8192), request_id: requestId }).strict(),
	claim_task: z.object({ task_seq: z.number().int().positive(), request_id: requestId }).strict(),
	appoint_leader: z
		.object({ seat_id: z.string().max(64).nullable(), request_id: requestId })
		.strict(),
	wait_for_messages: z.object({ after_seq: cursorSchema, wait_id: requestId }).strict(),
	cancel_wait: z.object({ wait_id: requestId }).strict(),
};
export type Action = keyof typeof schemas;
export const actions = Object.keys(schemas) as Action[];
type Waiter = { seat: string; finish: (status: string) => void };
type LogRow = { seq: number; event: string };
type SocketAttachment = { seat: string; expires: number };

export class Room extends DurableObject<Env> {
	private waiters = new Map<string, Waiter>();

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS log (seq INTEGER PRIMARY KEY AUTOINCREMENT, event TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS members (id TEXT PRIMARY KEY, seat TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS receipts (seat TEXT, request_id TEXT, fingerprint TEXT, result TEXT, PRIMARY KEY(seat, request_id));
      CREATE TABLE IF NOT EXISTS claims (task_seq INTEGER PRIMARY KEY, owner TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS rates (seat TEXT PRIMARY KEY, bucket INTEGER, count INTEGER);
    `);
	}

	private latest() {
		return this.ctx.storage.sql
			.exec<{ seq: number }>("SELECT COALESCE(MAX(seq), 0) AS seq FROM log")
			.one().seq;
	}

	private read(after = 0): Result {
		if (after > this.latest()) throw new Error("カーソルがログの末尾を超えています");
		const rows = this.ctx.storage.sql
			.exec<LogRow>("SELECT seq, event FROM log WHERE seq > ? ORDER BY seq LIMIT 101", after)
			.toArray();
		const events = rows
			.slice(0, 100)
			.map((row) => ({ ...JSON.parse(row.event), seq: row.seq }) as Event);
		const leader =
			this.ctx.storage.sql
				.exec<{ value: string | null }>("SELECT value FROM metadata WHERE key = 'leader'")
				.toArray()[0]?.value ?? null;
		const participants = this.ctx.storage.sql
			.exec<{ seat: string }>("SELECT seat FROM members ORDER BY id")
			.toArray()
			.map((row) => JSON.parse(row.seat) as Event["seat"]);
		return {
			events,
			cursor: events.at(-1)?.seq ?? after,
			has_more: rows.length > 100,
			leader,
			participants,
		};
	}

	private append(seat: Seat, type: string, data: Event["data"]): Event {
		if (this.latest() >= 20_000)
			throw new Error("部屋のログ上限です。新しい部屋を利用してください");
		const event = {
			type,
			seat: { id: seat.id, label: seat.label, kind: seat.kind },
			at: new Date().toISOString(),
			data,
		};
		const row = this.ctx.storage.sql
			.exec<{ seq: number }>(
				"INSERT INTO log(event) VALUES (?) RETURNING seq",
				JSON.stringify(event),
			)
			.one();
		return { ...event, seq: row.seq };
	}

	private rate(seat: Seat) {
		const bucket = Math.floor(Date.now() / 60_000);
		this.ctx.storage.sql.exec(
			`INSERT INTO rates(seat, bucket, count) VALUES (?, ?, 1)
      ON CONFLICT(seat) DO UPDATE SET bucket=excluded.bucket, count=CASE WHEN rates.bucket=excluded.bucket THEN rates.count+1 ELSE 1 END`,
			seat.id,
			bucket,
		);
		const count = this.ctx.storage.sql
			.exec<{ count: number }>("SELECT count FROM rates WHERE seat=?", seat.id)
			.one().count;
		if (count > 120) throw new Error("利用上限です。1 分待って再試行してください");
	}

	async execute(seat: Seat, action: Action, raw: unknown): Promise<Result> {
		try {
			return await this.executeInternal(seat, action, raw);
		} catch {
			return {
				status: "error",
				error: "操作・入力・利用上限を確認してください",
				events: [],
				cursor: 0,
				has_more: false,
			};
		}
	}

	private async executeInternal(seat: Seat, action: Action, raw: unknown): Promise<Result> {
		const input = schemas[action]?.parse(raw ?? {});
		if (!input) throw new Error("操作が不正です");
		this.rate(seat);
		const member =
			this.ctx.storage.sql.exec("SELECT id FROM members WHERE id=?", seat.id).toArray().length > 0;
		if (action !== "join" && !member) throw new Error("先に参加してください");
		if (action === "read") return this.read("after_seq" in input ? input.after_seq : 0);
		if (action === "cancel_wait" && "wait_id" in input) {
			this.waiters.get(`${seat.id}:${input.wait_id}`)?.finish("cancelled");
			return { ...this.read(this.latest()), status: "cancelled" };
		}
		if (action === "wait_for_messages" && "wait_id" in input && "after_seq" in input) {
			const after = schemas.wait_for_messages.parse(raw).after_seq;
			const available = this.read(after);
			if (available.events.length) return { ...available, status: "messages" };
			if (
				this.waiters.size >= 32 ||
				[...this.waiters.values()].some((waiter) => waiter.seat === seat.id)
			)
				throw new Error("待機上限です。既存の待機を停止してください");
			const key = `${seat.id}:${input.wait_id}`;
			return new Promise((resolve) => {
				const timer = setTimeout(() => finish("idle"), 55_000);
				const finish = (status: string) => {
					clearTimeout(timer);
					this.waiters.delete(key);
					resolve({ ...this.read(after), status });
				};
				this.waiters.set(key, { seat: seat.id, finish });
			});
		}
		const previousSeq = this.latest();
		const result = this.ctx.storage.transactionSync(() => {
			const fingerprint = JSON.stringify({ action, input });
			if ("request_id" in input) {
				const receipt = this.ctx.storage.sql
					.exec<{ fingerprint: string; result: string }>(
						"SELECT fingerprint,result FROM receipts WHERE seat=? AND request_id=?",
						seat.id,
						input.request_id,
					)
					.toArray()[0];
				if (receipt) {
					if (receipt.fingerprint !== fingerprint)
						throw new Error("同じ request_id の内容を変更できません");
					return JSON.parse(receipt.result) as Result;
				}
			}
			let event: Event | undefined;
			let claimed: boolean | undefined;
			let owner: string | undefined;
			if (action === "join") {
				if (!this.latest() && !(seat.kind === "human" && seat.canCreate))
					throw new Error("人間による部屋の作成が必要です");
				if (!member) {
					if (
						this.ctx.storage.sql
							.exec<{ count: number }>("SELECT COUNT(*) AS count FROM members")
							.one().count >= 64
					)
						throw new Error("参加者上限です");
					event = this.append(seat, "join", {});
					this.ctx.storage.sql.exec(
						"INSERT INTO members(id,seat) VALUES (?,?)",
						seat.id,
						JSON.stringify(event.seat),
					);
				}
				return this.read("after_seq" in input ? input.after_seq : 0);
			}
			if (action === "post" && "text" in input && "mentions" in input) {
				if (new TextEncoder().encode(input.text).length > 8192)
					throw new Error("本文は 8 KiB 以下です");
				const post = schemas.post.parse(raw);
				event = this.append(seat, "post", { text: post.text, mentions: post.mentions });
			} else if (action === "create_task" && "text" in input) {
				if (new TextEncoder().encode(input.text).length > 8192)
					throw new Error("本文は 8 KiB 以下です");
				event = this.append(seat, "task", { text: input.text });
			} else if (action === "claim_task" && "task_seq" in input) {
				const task = this.ctx.storage.sql
					.exec<LogRow>("SELECT seq,event FROM log WHERE seq=?", input.task_seq)
					.toArray()[0];
				if (!task || JSON.parse(task.event).type !== "task") throw new Error("タスクがありません");
				const existing = this.ctx.storage.sql
					.exec<{ owner: string }>("SELECT owner FROM claims WHERE task_seq=?", input.task_seq)
					.toArray()[0];
				claimed = !existing;
				owner = existing?.owner ?? seat.id;
				if (claimed) {
					this.ctx.storage.sql.exec(
						"INSERT INTO claims(task_seq,owner) VALUES (?,?)",
						input.task_seq,
						seat.id,
					);
					event = this.append(seat, "claim", { task_seq: input.task_seq, owner });
				}
			} else if (action === "appoint_leader" && "seat_id" in input) {
				if (seat.kind !== "human") throw new Error("人間だけが leader を任命できます");
				if (
					input.seat_id !== null &&
					!this.ctx.storage.sql.exec("SELECT id FROM members WHERE id=?", input.seat_id).toArray()
						.length
				)
					throw new Error("参加済み座席を指定してください");
				event = this.append(seat, "leader", { seat_id: input.seat_id });
				this.ctx.storage.sql.exec(
					"INSERT INTO metadata(key,value) VALUES ('leader',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
					input.seat_id,
				);
			} else throw new Error("操作が不正です");
			const response: Result = {
				events: [],
				cursor: this.latest(),
				has_more: false,
				event,
				...(claimed !== undefined ? { claimed, owner } : {}),
			};
			if ("request_id" in input) {
				if (
					this.ctx.storage.sql
						.exec<{ count: number }>("SELECT COUNT(*) AS count FROM receipts")
						.one().count >= 25_000
				)
					throw new Error("再送記録の上限です");
				this.ctx.storage.sql.exec(
					"INSERT INTO receipts(seat,request_id,fingerprint,result) VALUES (?,?,?,?)",
					seat.id,
					input.request_id,
					fingerprint,
					JSON.stringify(response),
				);
			}
			return response;
		});
		if (this.latest() === previousSeq) return result;
		for (const waiter of this.waiters.values()) waiter.finish("messages");
		for (const socket of this.ctx.getWebSockets()) {
			const attachment = socket.deserializeAttachment() as SocketAttachment;
			try {
				if (attachment.expires <= Date.now()) socket.close(1008, "再認証してください");
				else socket.send(JSON.stringify({ seq: this.latest() }));
			} catch {
				socket.close(1011, "再接続してください");
			}
		}
		return result;
	}

	async fetch(request: Request) {
		const attachment = JSON.parse(
			request.headers.get("X-Iruba-Internal") ?? "null",
		) as SocketAttachment | null;
		if (
			!attachment ||
			request.headers.get("Upgrade")?.toLowerCase() !== "websocket" ||
			attachment.expires <= Date.now()
		)
			return new Response("拒否", { status: 403 });
		if (
			!this.ctx.storage.sql.exec("SELECT id FROM members WHERE id=?", attachment.seat).toArray()
				.length
		)
			return new Response("先に参加してください", { status: 403 });
		const sockets = this.ctx.getWebSockets();
		if (
			sockets.length >= 64 ||
			sockets.filter(
				(socket) => (socket.deserializeAttachment() as SocketAttachment).seat === attachment.seat,
			).length >= 4
		)
			return new Response("接続上限", { status: 429 });
		const pair = new WebSocketPair();
		pair[1].serializeAttachment(attachment);
		this.ctx.acceptWebSocket(pair[1]);
		pair[1].send(JSON.stringify({ seq: this.latest() }));
		const alarm = await this.ctx.storage.getAlarm();
		if (!alarm || alarm > attachment.expires) await this.ctx.storage.setAlarm(attachment.expires);
		return new Response(null, {
			status: 101,
			webSocket: pair[0],
			headers: { "Sec-WebSocket-Protocol": "iruba" },
		});
	}

	async alarm() {
		let next = Infinity;
		for (const socket of this.ctx.getWebSockets()) {
			const { expires } = socket.deserializeAttachment() as SocketAttachment;
			if (expires <= Date.now()) socket.close(1008, "再認証してください");
			else next = Math.min(next, expires);
		}
		if (Number.isFinite(next)) await this.ctx.storage.setAlarm(next);
	}

	webSocketMessage(socket: WebSocket) {
		socket.close(1008, "投稿には HTTP を利用してください");
	}
	webSocketClose(socket: WebSocket, code: number) {
		if (code !== 1006) socket.close(1000, "接続終了");
	}
	webSocketError(socket: WebSocket) {
		socket.close(1011, "接続エラー");
	}
}
