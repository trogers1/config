import {
  type RequestMessage,
  type ResponseMessage,
} from "../modules/protocol.lib";
import { handleCallBegin } from "./beginCall";
import { handleCallCancel, handleCallRequest } from "./calls";
import { handleAskDecide } from "./decideAsk";
import { handleCallFinish } from "./finishCall";
import { succeeded, type HandlerConnection } from "./handler";
import { handleProfileOpenDraft } from "./openDraft";
import { handleSessionOpenUi } from "./openUi";
import { handlePostureSet } from "./posture";
import { handleExecRedeem } from "./redeem";
import { registerSession } from "./registerSession";
import {
  handleSessionExplain,
  handleSessionPrompt,
  handleSessionStatus,
} from "./sessionQueries";
import {
  handleProfileCommit,
  handleStoreImport,
  handleStoreRestore,
} from "./storeChange";
import {
  handleStoreReview,
  handleStoreReviewProfile,
  handleStoreReviewPrompt,
} from "./storeReview";

// What the daemon does with a request that has passed the protocol checks,
// which include the role check: each method goes to its own handler.

function handle({
  request,
  connection,
}: {
  readonly request: RequestMessage;
  readonly connection: HandlerConnection;
}): ResponseMessage | Promise<ResponseMessage> {
  switch (request.method) {
    case "session.register":
      return registerSession({ request, connection });
    case "call.request":
      return handleCallRequest({ request, connection });
    case "call.cancel":
      return handleCallCancel({ request, connection });
    case "call.begin":
      return handleCallBegin({ request, connection });
    case "call.finish":
      return handleCallFinish({ request, connection });
    case "exec.redeem":
      return handleExecRedeem({ request, connection });
    case "session.status":
      return handleSessionStatus({ request, connection });
    case "session.explain":
      return handleSessionExplain({ request, connection });
    case "session.prompt":
      return handleSessionPrompt({ request, connection });
    case "session.openUi":
      return handleSessionOpenUi({ request, connection });
    case "posture.set":
      return handlePostureSet({ request, connection });
    case "ask.decide":
      return handleAskDecide({ request, connection });
    case "profile.openDraft":
      return handleProfileOpenDraft({ request, connection });
    case "profile.commit":
      return handleProfileCommit({ request, connection });
    case "store.review":
      return handleStoreReview({ request, connection });
    case "store.reviewProfile":
      return handleStoreReviewProfile({ request, connection });
    case "store.reviewPrompt":
      return handleStoreReviewPrompt({ request, connection });
    case "store.import":
      return handleStoreImport({ request, connection });
    case "store.restore":
      return handleStoreRestore({ request, connection });
    case "sandbox.check":
      return connection.services.sandbox
        .check()
        .then((sandbox) => succeeded({ request, result: { sandbox } }));
  }
}

/**
 * Answer one request. Resolves with the response to write for it; a handler
 * that throws rejects, and the connection reports `internal_error`.
 */
export function dispatch({
  request,
  connection,
}: {
  readonly request: RequestMessage;
  readonly connection: HandlerConnection;
}): Promise<ResponseMessage> {
  return Promise.resolve().then(() => handle({ request, connection }));
}
