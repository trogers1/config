/**
 * The versioned wire protocol (D25) the daemon, the harness adapters,
 * `guard-exec` and the trusted UI share. The TypeBox schemas here are the
 * contract's source of truth; `npm run generate:protocol-schema` emits them
 * as JSON Schema for the Rust clients.
 */
export {
  ProtocolError,
  commonResponseErrorCodes,
  connectionErrorCodes,
  type ProtocolErrorCode,
} from "./errors";
export {
  askChoiceSchema,
  attestationSchema,
  epochSchema,
  execTicketSchema,
  exitCodeSchema,
  finalDecisionSchema,
  newEpoch,
  maxRequestId,
  maxOperationTextLength,
  maxRuleEditsPerSave,
  maxSoftwareFieldLength,
  maxStartupCwdLength,
  protocolSockets,
  sandboxFailureCodeSchema,
  sandboxFailureCodes,
  sessionPostureSchema,
  storeFailureCodeSchema,
  storeFailureCodes,
  type Attestation,
  type ProtocolRole,
  type ProtocolSocket,
  type ReplacedSource,
  type SandboxDenials,
  type SandboxFailureCode,
  type SandboxStatus,
  type StoreFailureCode,
  type StoreStatus,
} from "./values";
export {
  methodNames,
  protocolMethods,
  type MethodErrorCode,
  type MethodName,
  type MethodParams,
  type MethodResult,
} from "./methods";
export {
  eventNames,
  protocolEvents,
  type EventData,
  type EventName,
  type RoleEvent,
} from "./events";
export {
  connectionErrorFrame,
  daemonModeSchema,
  protocolVersion,
  type ErrorFrame,
  type EventMessage,
  type Hello,
  type RequestMessage,
  type ResponseMessage,
  type Welcome,
  type WireMessage,
} from "./messages";
export {
  FrameDecoder,
  encodeFrame,
  frameHeaderBytes,
  maxFrameBytes,
} from "./framing";
export { parseHandshakeReply, parseHello, parseMessage } from "./parse";
export { jsonSchemaDialect, protocolJsonSchemas } from "./jsonSchemas";
