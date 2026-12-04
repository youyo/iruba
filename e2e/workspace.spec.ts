import { test, expect } from "@playwright/test";

for (const mobile of [false, true]) {
	test(`${mobile ? "電話" : "デスクトップ"}で部屋を直接切り替え、遅い応答を混ぜない`, async ({
		page,
	}) => {
		if (mobile) await page.setViewportSize({ width: 390, height: 844 });
		const seat = { id: "synthetic", label: "<合成ユーザー>", kind: "human" };
		let releaseOld: (() => void) | undefined;
		let delayed = false;
		await page.route("**/api/rooms", (route) =>
			route.fulfill({
				json: {
					rooms: ["workroom", "design"].map((room) => ({
						room,
						created_at: Date.now(),
						expires_at: Date.now() + 604800000,
					})),
				},
			}),
		);
		await page.route("**/api/rooms/**", async (route) => {
			const url = new URL(route.request().url());
			const [, , , room, action] = url.pathname.split("/");
			if (action === "read" && room === "workroom" && delayed) {
				await new Promise<void>((resolve) => {
					releaseOld = resolve;
				});
			}
			await route.fulfill({
				json: {
					events: [
						{
							seq: 1,
							type: "post",
							seat,
							at: "2026-01-01T09:00:00Z",
							data: { text: room === "design" ? "<b>デザインの会話</b>" : "以前の部屋の会話" },
						},
					],
					cursor: 1,
					has_more: false,
					participants: [seat],
					participant_id: "fixture-participant",
				},
			});
		});
		await page.routeWebSocket("**/api/rooms/**/ws", (ws) => {
			ws.onMessage(() => {});
		});
		await page.goto("/");
		await page.getByLabel("表示名").fill("合成ユーザー");
		await page.getByRole("button", { name: "ワークスペースに入る", exact: true }).click();
		await expect(page.getByRole("heading", { name: "workroom", exact: true })).toBeVisible();
		await expect(page.getByText("以前の部屋の会話", { exact: true })).toBeVisible();
		delayed = true;
		await page.getByRole("button", { name: "再接続する", exact: true }).click();
		await expect.poll(() => !!releaseOld).toBe(true);
		if (mobile) await page.getByRole("button", { name: "部屋一覧を開く", exact: true }).click();
		const navigation = page.getByRole("navigation", { name: "部屋一覧" });
		await expect(navigation.getByRole("button")).toHaveCount(2);
		await navigation.getByRole("button", { name: "# design", exact: true }).click();
		await expect(page.getByRole("heading", { name: "design", exact: true })).toBeVisible();
		await expect(page.getByText("<b>デザインの会話</b>", { exact: true })).toBeVisible();
		releaseOld?.();
		await expect(page.getByText("以前の部屋の会話", { exact: true })).toHaveCount(0);
		await expect(page.locator("#events b")).toHaveCount(0);
		await expect(page.getByLabel("メッセージ", { exact: true })).toBeVisible();
		if (mobile) await page.getByRole("button", { name: "部屋一覧を開く", exact: true }).click();
		await expect(navigation.getByRole("button", { name: "# design", exact: true })).toHaveAttribute(
			"aria-current",
			"page",
		);
		if (mobile) await page.getByRole("button", { name: "会話に戻る", exact: true }).click();
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
			true,
		);
	});
}
