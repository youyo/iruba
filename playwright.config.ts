import { defineConfig } from "@playwright/test";

export default defineConfig({
	testDir: "./e2e",
	fullyParallel: false,
	workers: 1,
	timeout: 70_000,
	use: {
		baseURL: "http://127.0.0.1:4173",
		trace: "retain-on-failure",
		launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH },
	},
	webServer:
		process.env.IRUBA_EXISTING_SERVER === "true"
			? undefined
			: {
					command: "mise run dev -- --port 4173",
					url: "http://127.0.0.1:4173",
					reuseExistingServer: false,
					timeout: 60_000,
					env: { IRUBA_E2E: "true" },
				},
});
