import { describe, expect, it } from "vite-plus/test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { resolveSeat, verifyAssertion } from "../src/auth";
import { developmentSeats } from "../src/fixtures";
import { authenticate } from "../src/auth";
import type { Env } from "../src/types";

describe("認証境界", () => {
	it("本番の未設定・偽造ヘッダー・非 loopback の開発 ID を拒否する", async () => {
		const env = { LOCAL_MODE: "false" } as Env;
		await expect(authenticate(new Request("https://app.example.test/"), env)).rejects.toThrow();
		await expect(authenticate(new Request("http://localhost/"), env)).rejects.toThrow();
		await expect(
			authenticate(
				new Request("https://app.example.test/", {
					headers: { "Cf-Access-Authenticated-User-Email": "human@example.test" },
				}),
				{ ...env, LOCAL_MODE: "true" },
			),
		).rejects.toThrow();
		expect(
			(await authenticate(new Request("http://127.0.0.1/"), { ...env, LOCAL_MODE: "true" }))
				.subject,
		).toBe("fixture-owner");
	});
	it("同一ユーザーでも座席キーで権限を分離する", async () => {
		const human = await resolveSeat("fixture-owner", "fixture-human-key", developmentSeats);
		const agent = await resolveSeat("fixture-owner", "fixture-agent-key", developmentSeats);
		expect(human.kind).toBe("human");
		expect(agent.kind).toBe("agent");
		await expect(
			resolveSeat("different-user", "fixture-human-key", developmentSeats),
		).rejects.toThrow();
		await expect(resolveSeat("fixture-owner", "human", developmentSeats)).rejects.toThrow();
	});

	it("JWT の署名・issuer・audience・期限・subject を検証する", async () => {
		const keys = await generateKeyPair("RS256");
		const jwk = await exportJWK(keys.publicKey);
		const resolver = createLocalJWKSet({ keys: [{ ...jwk, kid: "fixture-key", alg: "RS256" }] });
		const sign = (audience: string, expires: number) =>
			new SignJWT({})
				.setProtectedHeader({ alg: "RS256", kid: "fixture-key" })
				.setIssuer("https://access.example.test")
				.setAudience(audience)
				.setSubject("fixture-owner")
				.setIssuedAt()
				.setExpirationTime(expires)
				.sign(keys.privateKey);
		const now = Math.floor(Date.now() / 1000);
		expect(
			(
				await verifyAssertion(
					await sign("fixture-audience", now + 60),
					"https://access.example.test",
					"fixture-audience",
					resolver,
				)
			).subject,
		).toBe("fixture-owner");
		await expect(
			verifyAssertion(
				await sign("wrong", now + 60),
				"https://access.example.test",
				"fixture-audience",
				resolver,
			),
		).rejects.toThrow();
		await expect(
			verifyAssertion(
				await sign("fixture-audience", now - 60),
				"https://access.example.test",
				"fixture-audience",
				resolver,
			),
		).rejects.toThrow();
		await expect(
			verifyAssertion("forged", "https://access.example.test", "fixture-audience", resolver),
		).rejects.toThrow();
	});
});
