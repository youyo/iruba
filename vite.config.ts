import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
	plugins: [
		cloudflare({
			inspectorPort: false,
			persistState: process.env.IRUBA_E2E === "true" ? false : undefined,
		}),
	],
	fmt: { useTabs: true },
	lint: {
		options: { typeAware: true, typeCheck: true },
	},
});
