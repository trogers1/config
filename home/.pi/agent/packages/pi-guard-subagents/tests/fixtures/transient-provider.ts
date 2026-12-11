import type { ExtensionAPI, ProviderConfig } from "@earendil-works/pi-coding-agent";

export const TRANSIENT_PROVIDER = "transient";
export const TRANSIENT_MODEL_ID = "held";
export const TRANSIENT_BASE_URL_ENV = "PI_TEST_TRANSIENT_BASE_URL";
export const DROP_TRANSIENT_COMMAND = "drop-transient";
/** Set to register the provider only once each session starts, after Pi chose its model. */
export const TRANSIENT_LATE_ENV = "PI_TEST_TRANSIENT_LATE";

/**
 * A real extension provider that a slash command removes again, so a later switch back to it fails.
 * Registered late, it is missing when Pi restores a session's model, as when Pi's availability
 * check for a provider has not finished in a rebuilt runtime; loaded before the package under test,
 * it is registered by the time that package's session_start runs.
 */
export default function transientProvider(pi: ExtensionAPI): void {
	const baseUrl = process.env[TRANSIENT_BASE_URL_ENV];
	if (!baseUrl) throw new Error(`${TRANSIENT_BASE_URL_ENV} is required`);
	const register = () =>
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
	if (process.env[TRANSIENT_LATE_ENV]) pi.on("session_start", register);
	else register();
	pi.registerCommand(DROP_TRANSIENT_COMMAND, {
		description: "Unregister the transient provider",
		handler: async () => {
			pi.unregisterProvider(TRANSIENT_PROVIDER);
		},
	});
}
