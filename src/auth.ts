import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { z } from "zod";
import { developmentSeats } from "./fixtures";
import type { Env, Seat } from "./types";

const seatSchema = z
	.object({
		id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
		label: z.string().min(1).max(80),
		kind: z.enum(["human", "agent"]),
		subject: z.string().min(1).max(256),
		keyHash: z.string().regex(/^[a-f0-9]{64}$/),
		rooms: z
			.array(z.string().regex(/^[a-z0-9-]{1,64}$/))
			.min(1)
			.max(32),
		canCreate: z.boolean(),
	})
	.strict();

const resolvers = new Map<string, JWTVerifyGetKey>();

export async function hashKey(key: string): Promise<string> {
	const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
	return Array.from(new Uint8Array(hash), (value) => value.toString(16).padStart(2, "0")).join("");
}

export function parseSeats(value: string): Seat[] {
	const seats = z.array(seatSchema).min(1).max(64).parse(JSON.parse(value));
	if (
		new Set(seats.map((seat) => seat.id)).size !== seats.length ||
		new Set(seats.map((seat) => seat.keyHash)).size !== seats.length ||
		seats.some((seat) => seat.kind === "agent" && seat.canCreate)
	) {
		throw new Error("座席設定が不正です");
	}
	return seats;
}

export async function resolveSeat(subject: string, key: string, seats: Seat[]): Promise<Seat> {
	if (key.length < 8 || key.length > 256) throw new Error("座席キーが無効です");
	const keyHash = await hashKey(key);
	const seat = seats.find(
		(candidate) => candidate.subject === subject && candidate.keyHash === keyHash,
	);
	if (!seat) throw new Error("座席キーが無効です");
	return seat;
}

export async function verifyAssertion(
	token: string,
	issuer: string,
	audience: string,
	resolver?: JWTVerifyGetKey,
) {
	if (!resolver) {
		resolver = resolvers.get(issuer);
		if (!resolver) {
			resolver = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer));
			resolvers.set(issuer, resolver);
		}
	}
	const { payload } = await jwtVerify(token, resolver, {
		issuer,
		audience,
		algorithms: ["RS256"],
		requiredClaims: ["sub", "exp", "iat"],
	});
	if (!payload.sub || !payload.exp || payload.type === "service")
		throw new Error("ユーザー認証が必要です");
	return { subject: payload.sub, expires: payload.exp * 1000 };
}

export function isLocal(request: Request, env: Env) {
	const url = new URL(request.url);
	return (
		env.LOCAL_MODE === "true" &&
		url.protocol === "http:" &&
		["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
	);
}

export async function authenticate(request: Request, env: Env) {
	if (isLocal(request, env)) {
		return {
			subject: "fixture-owner",
			expires: Date.now() + 3600_000,
			seats: developmentSeats,
			origin: new URL(request.url).origin,
		};
	}
	if (
		env.LOCAL_MODE !== "false" ||
		!env.ACCESS_ISSUER ||
		!env.ACCESS_AUD ||
		!env.CANONICAL_ORIGIN ||
		!env.SEATS
	) {
		throw new Error("本番認証設定が未完了です");
	}
	const issuer = new URL(env.ACCESS_ISSUER);
	if (
		issuer.protocol !== "https:" ||
		issuer.origin !== env.ACCESS_ISSUER ||
		!issuer.hostname.endsWith(".cloudflareaccess.com") ||
		new URL(request.url).origin !== env.CANONICAL_ORIGIN ||
		!env.CANONICAL_ORIGIN.startsWith("https://")
	)
		throw new Error("本番認証設定が不正です");
	const token = request.headers.get("Cf-Access-Jwt-Assertion");
	if (!token || token.length > 16384) throw new Error("Access 認証が必要です");
	return {
		...(await verifyAssertion(token, env.ACCESS_ISSUER, env.ACCESS_AUD)),
		seats: parseSeats(env.SEATS),
		origin: env.CANONICAL_ORIGIN,
	};
}
