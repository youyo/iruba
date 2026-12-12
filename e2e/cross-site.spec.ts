import { test, expect } from "@playwright/test";

const origin = `http://127.0.0.1:${process.env.IRUBA_E2E_PORT || "4173"}`;
const other = "https://other.example.test/";

test("別サイトのリンクから開いても 403 にならず、画面が表示される", async ({ page }) => {
	// Playwright の Request.headers() には Sec-Fetch-* が出ないため、実際に送られた値を CDP で取る。
	// 対象の document リクエストの requestId に結び付けて照合する
	const extraInfo = new Map<string, Record<string, string>>();
	const documents: string[] = [];
	const cdp = await page.context().newCDPSession(page);
	await cdp.send("Network.enable");
	cdp.on("Network.requestWillBeSentExtraInfo", ({ requestId, headers }) => {
		extraInfo.set(
			requestId,
			Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])),
		);
	});
	cdp.on("Network.requestWillBeSent", ({ requestId, type, request }) => {
		if (type === "Document" && request.url === `${origin}/`) documents.push(requestId);
	});
	await page.route(other, (route) =>
		route.fulfill({
			contentType: "text/html",
			body: `<!doctype html><title>other</title><a id="go" href="${origin}/">Iruba を開く</a>`,
		}),
	);
	await page.goto(other);
	const loaded = page.waitForResponse((response) => response.url() === `${origin}/`);
	await page.locator("#go").click();
	const response = await loaded;
	expect(documents).toHaveLength(1);
	expect(extraInfo.get(documents[0])).toMatchObject({
		"sec-fetch-site": "cross-site",
		"sec-fetch-mode": "navigate",
		"sec-fetch-dest": "document",
	});
	expect(response.status()).toBe(200);
	await expect(page).toHaveTitle(/Iruba/);
	await expect(page.locator("body")).not.toContainText("別 origin からの操作は許可されません");
});
