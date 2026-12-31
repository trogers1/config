import { ProfileConfigLoadError } from "../modules/core.lib";
import {
  type MethodResult,
  type ResponseMessage,
} from "../modules/protocol.lib";
import { GuardStoreFailedError } from "./guardStoreErrors";
import { failed, succeeded, type HandlerInput } from "./handler";
import { DraftRefusedError, openDraft, storeUnavailable } from "./profileDraft";
import { storeErrorText, storeRuntimeInputs } from "./storeReview";

/** Answer `profile.openDraft` from the source the store verifies now. */
export function handleProfileOpenDraft({
  request,
  connection: { services },
}: HandlerInput<"profile.openDraft">): ResponseMessage<"profile.openDraft"> {
  const { store } = services;
  let result: MethodResult<"profile.openDraft">;
  try {
    const { source, revision } = store.verifiedSource();
    const snapshot = store.loadSource({
      source,
      runtimeInputs: storeRuntimeInputs({ services }),
    });
    result = {
      draft: openDraft({ params: request.params, snapshot }),
      revision,
    };
  } catch (cause) {
    const error =
      cause instanceof GuardStoreFailedError ||
      cause instanceof ProfileConfigLoadError
        ? storeUnavailable({ cause })
        : cause;
    // Opening a draft validates none, so it has no `draft_refused`.
    if (!(error instanceof DraftRefusedError) || error.code === "draft_refused")
      throw error;
    return failed({
      request,
      code: error.code,
      message: storeErrorText({ error }),
    });
  }
  return succeeded({ request, result });
}
