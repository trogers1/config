import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const MODEL_SELECT_DELAY_ENV = "PI_TEST_MODEL_SELECT_DELAY_MS";

/** Holds every model switch open: Pi changes the live model, then awaits this handler. */
export default function slowModelSelect(pi: ExtensionAPI): void {
	const delay = Number(process.env[MODEL_SELECT_DELAY_ENV]);
	if (!Number.isInteger(delay) || delay <= 0) throw new Error(`${MODEL_SELECT_DELAY_ENV} must be a positive integer`);
	pi.on("model_select", async () => {
		await new Promise((resolve) => setTimeout(resolve, delay));
	});
}
