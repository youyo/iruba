import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig(({ mode }) => ({
	worker: {
		name: "iruba",
		entrypoint,
		compatibilityDate: "2026-11-23",
		workersDev: false,
		previewUrls: false,
		assets: { runWorkerFirst: true },
		observability: { enabled: true, traces: { enabled: true } },
		exports: { Room: exports.durableObject({ storage: "sqlite" }) },
		env: {
			ROOMS: bindings.durableObject({ worker: "iruba", exportName: "Room" }),
			ASSETS: bindings.assets(),
			LOCAL_MODE: bindings.text(mode === "development" ? "true" : "false"),
			ACCESS_ISSUER: bindings.secret(),
			ACCESS_AUD: bindings.secret(),
			CANONICAL_ORIGIN: bindings.secret(),
			SEATS: bindings.secret(),
		},
	},
}));
