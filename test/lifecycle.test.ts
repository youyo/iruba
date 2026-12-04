import { env } from "cloudflare:test";
import { expect, it } from "vite-plus/test";
import worker from "../src/index";
import type { Env } from "../src/types";

it("作成・参加は座席キーなし、部屋は明示的に作成する", async () => {
	const local = { ...(env as Env), LOCAL_MODE: "true" };
	const call = (path: string, data?: unknown) =>
		worker.fetch(
			new Request(
				"http://127.0.0.1" + path,
				data === undefined
					? {}
					: {
							method: "POST",
							headers: { "Content-Type": "application/json" },
							body: JSON.stringify(data),
						},
			),
			local,
		);
	expect((await call("/api/rooms/missing/join", { name: "Fixture" })).status).toBe(404);
	expect((await call("/api/rooms", { room: "fixture-lifecycle" })).status).toBe(201);
	expect(await (await call("/api/rooms")).json()).toMatchObject({
		rooms: [{ room: "fixture-lifecycle" }],
	});
	expect(
		await (await call("/api/rooms/fixture-lifecycle/join", { name: "Fixture" })).json(),
	).toHaveProperty("participant_id");
});
