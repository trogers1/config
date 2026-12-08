import type { ExtensionAPI, ProviderConfig } from "@earendil-works/pi-coding-agent";

export const TRANSIENT_PROVIDER = "transient";
export const TRANSIENT_MODEL_ID = "held";
export const TRANSIENT_BASE_URL_ENV = "PI_TEST_TRANSIENT_BASE_URL";
export const DROP_TRANSIENT_COMMAND = "drop-transient";

/** A real extension provider that a slash command removes again, so a later switch back to it fails. */
export default function transientProvider(pi: ExtensionAPI): void {
	const baseUrl = process.env[TRANSIENT_BASE_URL_ENV];
	if (!baseUrl) throw new Error(`${TRANSIENT_BASE_URL_ENV} is required`);
	pi.registerProvider(TRANSIENT_PROVIDER, {
		baseUrl,
		api: "openai-completions",
		apiKey: "local",
		models: [
			{
				id: TRANSIENT_MODEL_ID,
				name: "transient",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 32000,
				maxTokens: 1024,
			},
		],
	} satisfies ProviderConfig);
	pi.registerCommand(DROP_TRANSIENT_COMMAND, {
		description: "Unregister the transient provider",
		handler: async () => {
			pi.unregisterProvider(TRANSIENT_PROVIDER);
		},
	});
}
