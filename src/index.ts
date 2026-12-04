import { authenticate, resolveSeat } from "./auth";
import { actions, type Action } from "./room";
import { handleMcp } from "./mcp";
import type { Env, Seat } from "./types";
export { Room } from "./room";

export async function boundedJson(request: Request): Promise<unknown> {
	if (!request.headers.get("Content-Type")?.toLowerCase().startsWith("application/json"))
		throw new Error("application/json が必要です");
	const reader = request.body?.getReader();
	if (!reader) throw new Error("JSON 本文が必要です");
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		while (true) {
			const chunk = await reader.read();
			if (chunk.done) break;
			size += chunk.value.byteLength;
			if (size > 24_576) {
				await reader.cancel();
				throw new Error("リクエスト上限は 24 KiB です");
			}
			chunks.push(chunk.value);
		}
	} finally {
		reader.releaseLock();
	}
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.length;
	}
	return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
}

export function authorizeRoom(seat: Seat, room: string) {
	if (!/^[a-z0-9-]{1,64}$/.test(room) || !seat.rooms.includes(room))
		throw new Error("この部屋への権限がありません");
}

function secure(response: Response) {
	if (response.status === 101) return response;
	const headers = new Headers(response.headers);
	headers.set(
		"Content-Security-Policy",
		"default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
	);
	headers.set("X-Content-Type-Options", "nosniff");
	headers.set("Referrer-Policy", "no-referrer");
	headers.set("Cache-Control", "no-store");
	return new Response(response.body, { status: response.status, headers });
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		try {
			const auth = await authenticate(request, env);
			const url = new URL(request.url);
			const origin = request.headers.get("Origin");
			if (
				(origin && origin !== auth.origin) ||
				request.headers.get("Sec-Fetch-Site") === "cross-site"
			)
				return secure(new Response("別 origin からの操作は許可されません", { status: 403 }));
			if (url.pathname === "/mcp") return secure(await handleMcp(request, env, auth));
			const upgrading = request.headers.get("Upgrade")?.toLowerCase() === "websocket";
			const protocol = request.headers
				.get("Sec-WebSocket-Protocol")
				?.split(",")
				.map((value) => value.trim());
			const seatKey = upgrading
				? protocol?.find((value) => value.startsWith("seat."))?.slice(5)
				: request.headers.get("X-Iruba-Seat-Key");
			if (url.pathname === "/api/me") {
				if (request.method !== "GET")
					return secure(new Response("GET が必要です", { status: 405 }));
				const seat = await resolveSeat(auth.subject, seatKey ?? "", auth.seats);
				return secure(
					Response.json({ id: seat.id, label: seat.label, kind: seat.kind, rooms: seat.rooms }),
				);
			}
			const route = url.pathname.match(/^\/api\/rooms\/([a-z0-9-]{1,64})\/([a-z_]+)$/);
			if (route) {
				const [, room, action] = route;
				const seat = await resolveSeat(auth.subject, seatKey ?? "", auth.seats);
				authorizeRoom(seat, room);
				const stub = env.ROOMS.getByName(room);
				if (action === "ws") {
					if (
						!upgrading ||
						request.method !== "GET" ||
						origin !== auth.origin ||
						!protocol?.includes("iruba")
					)
						return secure(
							new Response("同一 origin の WebSocket upgrade が必要です", { status: 403 }),
						);
					return await stub.fetch(
						new Request(request.url, {
							headers: {
								Upgrade: "websocket",
								"Sec-WebSocket-Protocol": "iruba",
								"X-Iruba-Internal": JSON.stringify({
									seat: seat.id,
									expires: Math.min(auth.expires, Date.now() + 3600_000),
								}),
							},
						}),
					);
				}
				if (!actions.includes(action as Action))
					return secure(new Response("操作がありません", { status: 404 }));
				if (request.method !== "POST")
					return secure(new Response("POST が必要です", { status: 405 }));
				const result = await stub.execute(seat, action as Action, await boundedJson(request));
				return secure(Response.json(result, { status: result.status === "error" ? 403 : 200 }));
			}
			if (url.pathname.startsWith("/api/"))
				return secure(new Response("見つかりません", { status: 404 }));
			if (request.method !== "GET" && request.method !== "HEAD")
				return secure(new Response("GET が必要です", { status: 405 }));
			return secure(await env.ASSETS.fetch(request));
		} catch {
			return secure(
				Response.json({ error: "認証・権限・入力・利用上限を確認してください" }, { status: 403 }),
			);
		}
	},
} satisfies ExportedHandler<Env>;
