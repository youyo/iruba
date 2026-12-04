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

test("狭いスマホで入力時も投稿ボタンが表示領域に収まる", async ({ page, request }) => {
	const room = "fixture-phone-" + crypto.randomUUID().slice(0, 8);
	await request.post("/api/rooms", { data: { room } });
	await page.setViewportSize({ width: 320, height: 680 });
	await page.goto("/");
	await page.getByLabel("表示名").fill("モバイル試験");
	await page.getByRole("button", { name: "ワークスペースに入る" }).click();
	await page.getByRole("button", { name: "部屋一覧を開く" }).click();
	await page.getByRole("button", { name: "# " + room }).click();
	const message = page.getByLabel("メッセージ");
	await message.focus();
	expect(
		await message.evaluate((item) => parseFloat(getComputedStyle(item).fontSize)),
	).toBeGreaterThanOrEqual(16);
	await page.evaluate(() => {
		const viewport = window.visualViewport!;
		Object.defineProperty(viewport, "height", { configurable: true, value: 350 });
		viewport.dispatchEvent(new Event("resize"));
	});
	const post = page.getByRole("button", { name: "投稿する" });
	await expect
		.poll(async () => (await post.boundingBox())!.y + (await post.boundingBox())!.height)
		.toBeLessThanOrEqual(350);
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
});

test("投稿欄は空のとき1行で、入力に合わせて伸縮し送信後に戻る", async ({ page, request }) => {
	const room = "fixture-composer-" + crypto.randomUUID().slice(0, 8);
	await request.post("/api/rooms", { data: { room } });
	await page.setViewportSize({ width: 320, height: 650 });
	await page.goto("/");
	await page.getByLabel("表示名").fill("入力欄の試験");
	await page.getByRole("button", { name: "ワークスペースに入る" }).click();
	await page.getByRole("button", { name: "部屋一覧を開く" }).click();
	await page.getByRole("button", { name: "# " + room }).click();
	const form = page.getByRole("form", { name: "投稿" });
	const message = page.getByLabel("メッセージ", { exact: true });
	const post = page.getByRole("button", { name: "投稿する" });
	const height = async () => (await form.boundingBox())!.height;
	expect(await height()).toBeLessThanOrEqual(54);
	const initial = await height();
	await expect(post).toBeDisabled();
	await message.fill("一行だけ");
	expect(await height()).toBe(initial);
	await expect(post).toBeEnabled();
	await message.fill("一行目\n二行目\n三行目");
	expect(await height()).toBeGreaterThan(initial + 20);
	await message.fill(Array.from({ length: 30 }, (_, i) => "行 " + i).join("\n"));
	expect(await height()).toBeLessThan(185);
	expect(await message.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
	await message.fill("送信できた\n二行目");
	await post.click();
	await expect(page.getByText("送信できた 二行目")).toBeVisible();
	await expect(message).toHaveValue("");
	expect(await height()).toBe(initial);
	await expect(post).toBeDisabled();
});
