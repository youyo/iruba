import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import { retention, shapes, type Action } from "./protocol";
import type { Env, Event, Participant, Result, RoomInfo } from "./types";

type Waiter = { room: string; finish: (status: string) => void };
type Attachment = { room: string; subject: string; expires: number };
type Member = Participant & { subject: string; seen: number };
const presence = 3 * 60_000;
const error = (status: string, message: string): Result => ({
	status,
	error: message,
	events: [],
	cursor: 0,
	has_more: false,
});

export class Room extends DurableObject<Env> {
	private waiters = new Map<string, Waiter>();

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		ctx.storage.sql.exec(`
			CREATE TABLE IF NOT EXISTS rooms_v2 (room TEXT PRIMARY KEY, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, seq INTEGER NOT NULL DEFAULT 0);
			CREATE TABLE IF NOT EXISTS posts_v2 (room TEXT, seq INTEGER, event TEXT NOT NULL, PRIMARY KEY(room,seq));
			CREATE TABLE IF NOT EXISTS members_v2 (room TEXT, id TEXT, subject TEXT NOT NULL, label TEXT NOT NULL, kind TEXT NOT NULL, seen INTEGER NOT NULL, PRIMARY KEY(room,id));
			CREATE TABLE IF NOT EXISTS receipts_v2 (room TEXT, participant TEXT, request_id TEXT, fingerprint TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY(room,participant,request_id));
			CREATE TABLE IF NOT EXISTS rates_v2 (scope TEXT, subject TEXT, bucket INTEGER, count INTEGER, PRIMARY KEY(scope,subject));
		`);
	}

	private get sql() {
		return this.ctx.storage.sql;
	}

	private info(room: string) {
		return this.sql
			.exec<RoomInfo & { seq: number }>("SELECT * FROM rooms_v2 WHERE room=?", room)
			.toArray()[0];
	}

	private sockets(room?: string) {
		return this.ctx.getWebSockets(room).map((socket) => ({
			socket,
			attachment: socket.deserializeAttachment() as Attachment,
		}));
	}

	private purge(now: number) {
		const expired = this.sql
			.exec<{ room: string }>("SELECT room FROM rooms_v2 WHERE expires_at<=?", now)
			.toArray();
		if (!expired.length) return;
		this.ctx.storage.transactionSync(() => {
			for (const { room } of expired) {
				for (const table of ["posts_v2", "members_v2", "receipts_v2"])
					this.sql.exec(`DELETE FROM ${table} WHERE room=?`, room);
				this.sql.exec("DELETE FROM rates_v2 WHERE scope=?", room);
				this.sql.exec("DELETE FROM rooms_v2 WHERE room=?", room);
			}
		});
		for (const { room } of expired) {
			for (const waiter of this.waiters.values())
				if (waiter.room === room) waiter.finish("not_found");
			for (const { socket } of this.sockets(room)) socket.close(1001, "部屋の保存期限が過ぎました");
		}
	}

	private async schedule() {
		const alarm = await this.ctx.storage.getAlarm();
		const nextRoom = this.sql
			.exec<{ next: number | null }>("SELECT MIN(expires_at) AS next FROM rooms_v2")
			.one().next;
		const next = this.sockets().reduce(
			(min, { attachment }) =>
				attachment?.expires > Date.now() ? Math.min(min, attachment.expires) : min,
			nextRoom ?? Infinity,
		);
		// An already-armed earlier alarm can safely recompute the deadline.
		if (Number.isFinite(next) && (alarm === null || next < alarm))
			await this.ctx.storage.setAlarm(next);
	}

	list() {
		this.purge(Date.now());
		return {
			rooms: this.sql
				.exec<RoomInfo>("SELECT room,created_at,expires_at FROM rooms_v2 ORDER BY room")
				.toArray(),
		};
	}

	async create(subject: string, room: string) {
		const now = Date.now();
		this.purge(now);
		const existing = this.info(room);
		if (existing)
			return {
				status: "exists",
				room,
				created_at: existing.created_at,
				expires_at: existing.expires_at,
			};
		if (
			!this.rate("$create", subject, 10) ||
			this.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM rooms_v2").one().count >= 128
		)
			return { status: "error", error: "部屋の作成上限です" };
		const expires_at = now + retention;
		this.sql.exec(
			"INSERT INTO rooms_v2(room,created_at,expires_at) VALUES (?,?,?)",
			room,
			now,
			expires_at,
		);
		await this.schedule();
		return { status: "created", room, created_at: now, expires_at };
	}

	private rate(scope: string, subject: string, limit = 240) {
		const bucket = Math.floor(Date.now() / 60_000);
		this.sql.exec("DELETE FROM rates_v2 WHERE scope=? AND bucket < ?", scope, bucket - 1);
		return (
			this.sql
				.exec<{ count: number }>(
					`
			INSERT INTO rates_v2(scope,subject,bucket,count) VALUES (?,?,?,1)
			ON CONFLICT(scope,subject) DO UPDATE SET bucket=excluded.bucket,count=CASE WHEN rates_v2.bucket=excluded.bucket THEN rates_v2.count+1 ELSE 1 END
			RETURNING count`,
					scope,
					subject,
					bucket,
				)
				.one().count <= limit
		);
	}

	private read(room: string, after = 0): Result {
		const info = this.info(room);
		if (!info || info.expires_at <= Date.now()) return error("not_found", "部屋がありません");
		if (after > info.seq) return error("error", "カーソルがログの末尾を超えています");
		const rows = this.sql
			.exec<{ event: string }>(
				"SELECT event FROM posts_v2 WHERE room=? AND seq>? ORDER BY seq LIMIT 101",
				room,
				after,
			)
			.toArray();
		const events = rows.slice(0, 100).map(({ event }) => JSON.parse(event) as Event);
		const participants = this.sql
			.exec<Participant>(
				"SELECT id,label,kind FROM members_v2 WHERE room=? AND seen>? ORDER BY label,id",
				room,
				Date.now() - presence,
			)
			.toArray();
		return {
			events,
			cursor: events.at(-1)?.seq ?? after,
			has_more: rows.length > 100,
			participants,
		};
	}

	private signal(room: string) {
		for (const { socket, attachment } of this.sockets(room)) {
			try {
				if (attachment.expires <= Date.now()) socket.close(1008, "再認証してください");
				else socket.send(JSON.stringify({ seq: this.info(room)?.seq ?? 0 }));
			} catch {
				socket.close(1011, "再接続してください");
			}
		}
	}

	async execute(
		subject: string,
		room: string,
		action: Action,
		raw: unknown,
		kind: Participant["kind"],
		expires = Infinity,
	): Promise<Result> {
		try {
			const now = Date.now();
			this.purge(now);
			const info = this.info(room);
			if (!info) return error("not_found", "部屋がありません");
			if (!this.rate(room, subject))
				return error("error", "利用上限です。1分待って再試行してください");
			if (action === "read")
				return this.read(room, z.strictObject(shapes.read).parse(raw).after_seq);
			if (action === "join") {
				const input = z.strictObject(shapes.join).parse(raw);
				if (input.after_seq > info.seq) return error("error", "カーソルがログの末尾を超えています");
				const id = input.participant_id ?? crypto.randomUUID();
				const existing = this.sql
					.exec<Member>(
						"SELECT id,subject,label,kind,seen FROM members_v2 WHERE room=? AND id=?",
						room,
						id,
					)
					.toArray()[0];
				if (
					input.participant_id &&
					(!existing || existing.subject !== subject || existing.kind !== kind)
				)
					return error("error", "参加情報がありません。participant_id なしで join してください");
				if (
					!existing &&
					this.sql
						.exec<{ count: number }>("SELECT COUNT(*) AS count FROM members_v2 WHERE room=?", room)
						.one().count >= 1024
				)
					return error("error", "参加履歴の上限です");
				this.sql.exec(
					"INSERT INTO members_v2(room,id,subject,label,kind,seen) VALUES (?,?,?,?,?,?) ON CONFLICT(room,id) DO UPDATE SET label=excluded.label,seen=excluded.seen",
					room,
					id,
					subject,
					input.name,
					kind,
					now,
				);
				if (!existing || existing.label !== input.name || existing.seen <= now - presence)
					this.signal(room);
				return { ...this.read(room, input.after_seq), participant_id: id };
			}
			const input = z.strictObject(shapes[action]).parse(raw);
			const id = input.participant_id;
			const member = this.sql
				.exec<Member>(
					"SELECT id,subject,label,kind,seen FROM members_v2 WHERE room=? AND id=? AND subject=? AND kind=?",
					room,
					id,
					subject,
					kind,
				)
				.toArray()[0];
			if (!member) return error("error", "先に join してください");
			if (action === "leave") {
				this.sql.exec("DELETE FROM members_v2 WHERE room=? AND id=?", room, id);
				this.waiters.get(id)?.finish("left");
				this.signal(room);
				return { ...this.read(room, info.seq), status: "left" };
			}
			this.sql.exec("UPDATE members_v2 SET seen=? WHERE room=? AND id=?", now, room, id);
			if (action === "wait" && "after_seq" in input) {
				const after = input.after_seq;
				const available = this.read(room, after);
				if (available.error) return available;
				if (available.events.length) return { ...available, status: "messages" };
				if (
					this.waiters.has(id) ||
					this.waiters.size >= 256 ||
					[...this.waiters.values()].filter((waiter) => waiter.room === room).length >= 32
				)
					return error("error", "待機上限です");
				return new Promise((resolve) => {
					const finish = (status: string) => {
						clearTimeout(timer);
						this.waiters.delete(id);
						const result =
							Date.now() >= expires ? error("error", "再認証してください") : this.read(room, after);
						resolve(result.error ? result : { ...result, status });
					};
					const timer = setTimeout(
						() => finish("idle"),
						Math.max(0, Math.min(55_000, expires - Date.now())),
					);
					this.waiters.set(id, { room, finish });
				});
			}
			if (action !== "post" || !("text" in input)) return error("error", "操作がありません");
			if (!input.text.trim() || new TextEncoder().encode(input.text).length > 8192)
				return error("error", "本文は空白を除き1文字以上、8 KiB 以下です");
			const existing = this.sql
				.exec<{ fingerprint: string; seq: number }>(
					"SELECT fingerprint,seq FROM receipts_v2 WHERE room=? AND participant=? AND request_id=?",
					room,
					id,
					input.request_id,
				)
				.toArray()[0];
			const buffer = await crypto.subtle.digest(
				"SHA-256",
				new TextEncoder().encode(JSON.stringify([input.text, input.mentions])),
			);
			const fingerprint = Array.from(new Uint8Array(buffer), (byte) =>
				byte.toString(16).padStart(2, "0"),
			).join("");
			// Crypto yields: recheck the active room, participant and receipt before committing.
			const committed = this.ctx.storage.transactionSync(() => {
				const when = Date.now();
				const current = this.info(room);
				if (!current || current.created_at !== info.created_at || current.expires_at <= when)
					return { result: error("not_found", "部屋がありません"), appended: false };
				if (
					!this.sql.exec("SELECT id FROM members_v2 WHERE room=? AND id=?", room, id).toArray()
						.length
				)
					return { result: error("error", "先に join してください"), appended: false };
				const receipt =
					existing ??
					this.sql
						.exec<{ fingerprint: string; seq: number }>(
							"SELECT fingerprint,seq FROM receipts_v2 WHERE room=? AND participant=? AND request_id=?",
							room,
							id,
							input.request_id,
						)
						.toArray()[0];
				if (receipt) {
					if (receipt.fingerprint !== fingerprint)
						return {
							result: error("error", "同じ request_id の内容は変えられません"),
							appended: false,
						};
					const event = JSON.parse(
						this.sql
							.exec<{ event: string }>(
								"SELECT event FROM posts_v2 WHERE room=? AND seq=?",
								room,
								receipt.seq,
							)
							.one().event,
					) as Event;
					return {
						result: { events: [], cursor: event.seq, has_more: false, event },
						appended: false,
					};
				}
				if (current.seq >= 4000)
					return {
						result: error("error", "ログ上限です。新しい部屋を利用してください"),
						appended: false,
					};
				const seq = current.seq + 1;
				const event: Event = {
					seq,
					type: "post",
					seat: { id, label: member.label, kind: member.kind },
					at: new Date(when).toISOString(),
					data: { text: input.text, mentions: input.mentions },
				};
				this.sql.exec(
					"INSERT INTO posts_v2(room,seq,event) VALUES (?,?,?)",
					room,
					seq,
					JSON.stringify(event),
				);
				this.sql.exec(
					"INSERT INTO receipts_v2(room,participant,request_id,fingerprint,seq) VALUES (?,?,?,?,?)",
					room,
					id,
					input.request_id,
					fingerprint,
					seq,
				);
				this.sql.exec(
					"UPDATE rooms_v2 SET seq=?,expires_at=? WHERE room=?",
					seq,
					when + retention,
					room,
				);
				return { result: { events: [], cursor: seq, has_more: false, event }, appended: true };
			});
			if (committed.appended) {
				for (const waiter of this.waiters.values())
					if (waiter.room === room) waiter.finish("messages");
				this.signal(room);
			}
			return committed.result;
		} catch {
			return error("error", "入力・操作を確認してください");
		}
	}

	async fetch(request: Request) {
		const attachment = JSON.parse(
			request.headers.get("X-Iruba-Internal") ?? "null",
		) as Attachment | null;
		if (
			!attachment ||
			request.headers.get("Upgrade")?.toLowerCase() !== "websocket" ||
			attachment.expires <= Date.now()
		)
			return new Response("拒否", { status: 403 });
		this.purge(Date.now());
		const room = this.info(attachment.room);
		if (!room) return new Response("部屋がありません", { status: 404 });
		if (
			this.sockets().length >= 256 ||
			this.sockets(attachment.room).length >= 64 ||
			this.sockets(attachment.room).filter(
				({ attachment: other }) => other.subject === attachment.subject,
			).length >= 8
		)
			return new Response("接続上限", { status: 429 });
		const pair = new WebSocketPair();
		pair[1].serializeAttachment(attachment);
		this.ctx.acceptWebSocket(pair[1], [attachment.room]);
		pair[1].send(JSON.stringify({ seq: room.seq }));
		await this.schedule();
		return new Response(null, {
			status: 101,
			webSocket: pair[0],
			headers: { "Sec-WebSocket-Protocol": "iruba" },
		});
	}

	async alarm() {
		const now = Date.now();
		this.purge(now);
		for (const { socket, attachment } of this.sockets())
			if (attachment.expires <= now) socket.close(1008, "再認証してください");
		await this.schedule();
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
