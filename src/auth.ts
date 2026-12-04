import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import type { Env } from "./types";

const resolvers = new Map<string, JWTVerifyGetKey>();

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
			origin: new URL(request.url).origin,
		};
	}
	if (
		env.LOCAL_MODE !== "false" ||
		!env.ACCESS_ISSUER ||
		!env.ACCESS_AUD ||
		!env.CANONICAL_ORIGIN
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
		origin: env.CANONICAL_ORIGIN,
	};
}
