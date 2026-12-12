import { authenticate } from "./auth";
import { actions, createSchema, roomName, workspaceName, type Action } from "./protocol";
import { handleMcp } from "./mcp";
import type { Env } from "./types";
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

// cross-site でも通すのは、静的ページへのトップレベルのページ移動だけ。
// 他サイトのリンクや Access のログインからの戻りがここに入る。
function isTopLevelNavigation(request: Request, url: URL) {
	return (
		(request.method === "GET" || request.method === "HEAD") &&
		request.headers.get("Sec-Fetch-Mode") === "navigate" &&
		request.headers.get("Sec-Fetch-Dest") === "document" &&
		!request.headers.has("Upgrade") &&
		!url.pathname.startsWith("/api") &&
		url.pathname !== "/mcp"
	);
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		try {
			const auth = await authenticate(request, env);
			const url = new URL(request.url);
			const origin = request.headers.get("Origin");
			if (
				(origin && origin !== auth.origin) ||
				(request.headers.get("Sec-Fetch-Site") === "cross-site" &&
					!isTopLevelNavigation(request, url))
			)
				return secure(new Response("別 origin からの操作は許可されません", { status: 403 }));
			if (url.pathname === "/mcp") return secure(await handleMcp(request, env, auth));
			const upgrading = request.headers.get("Upgrade")?.toLowerCase() === "websocket";
			const protocol = request.headers
				.get("Sec-WebSocket-Protocol")
				?.split(",")
				.map((value) => value.trim());
			const stub = env.ROOMS.getByName(workspaceName);
			if (url.pathname === "/api/rooms") {
				if (request.method === "GET") return secure(Response.json(await stub.list()));
				if (request.method !== "POST")
					return secure(new Response("GET または POST が必要です", { status: 405 }));
				const { room } = createSchema.parse(await boundedJson(request));
				const result = await stub.create(auth.subject, room);
				return secure(
					Response.json(result, {
						status: result.status === "created" ? 201 : result.status === "exists" ? 200 : 429,
					}),
				);
			}
			const route = url.pathname.match(/^\/api\/rooms\/([a-z0-9-]{1,64})\/([a-z_]+)$/);
			if (route) {
				const [, value, action] = route;
				const room = roomName.parse(value);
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
					return secure(
						await stub.fetch(
							new Request(request.url, {
								headers: {
									Upgrade: "websocket",
									"Sec-WebSocket-Protocol": "iruba",
									"X-Iruba-Internal": JSON.stringify({
										room,
										subject: auth.subject,
										expires: Math.min(auth.expires, Date.now() + 3600_000),
									}),
								},
							}),
						),
					);
				}
				if (!actions.includes(action as Action))
					return secure(new Response("操作がありません", { status: 404 }));
				if (request.method !== "POST")
					return secure(new Response("POST が必要です", { status: 405 }));
				const result = await stub.execute(
					auth.subject,
					room,
					action as Action,
					await boundedJson(request),
					"human",
					auth.expires,
				);
				return secure(
					Response.json(result, {
						status: result.status === "not_found" ? 404 : result.status === "error" ? 400 : 200,
					}),
				);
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
