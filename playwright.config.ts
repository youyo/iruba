import { defineConfig } from "@playwright/test";

const port = process.env.IRUBA_E2E_PORT || "4173";
const origin = `http://127.0.0.1:${port}`;

export default defineConfig({
	testDir: "./e2e",
	fullyParallel: false,
	workers: 1,
	timeout: 70_000,
	reporter: "line",
	use: {
		baseURL: origin,
		trace: "retain-on-failure",
		launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH },
	},
	webServer:
		process.env.IRUBA_EXISTING_SERVER === "true"
			? undefined
			: {
					command: `mise run dev -- --port ${port}`,
					url: origin,
					gracefulShutdown: { signal: "SIGTERM", timeout: 1000 },
					reuseExistingServer: false,
					timeout: 60_000,
					env: { IRUBA_E2E: "true" },
				},
});
