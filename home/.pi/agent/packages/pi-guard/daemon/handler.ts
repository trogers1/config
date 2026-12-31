import { type PeerIdentity } from "../modules/peerIdentity";
import {
  type EventMessage,
  type MethodErrorCode,
  type MethodName,
  type MethodResult,
  type ProtocolRole,
  type RequestMessage,
  type ResponseMessage,
} from "../modules/protocol.lib";
import { type ApproverHub } from "./approverHub";
import { type AskBroker } from "./askBroker";
import { type AuditLog } from "./auditLog";
import { type DenialMonitor } from "./denialMonitor";
import { type GuardStore } from "./guardStore";
import { type ReviewSlot } from "./reviewSlot";
import { type SandboxGate } from "./sandboxGate";
import { type SessionRegistry } from "./sessions";
import { type TicketStore } from "./tickets";

// What every request handler is given, and the one way it reports an
// expected failure.

/** What a handler may use of the running daemon, shared by every connection. */
export type DaemonServices = {
  readonly store: GuardStore;
  /** Where lifecycle facts are recorded; an append may throw. */
  readonly audit: Pick<AuditLog, "append">;
  readonly registry: SessionRegistry;
  /** The connected approvers, which events about sessions and asks go to. */
  readonly approvers: ApproverHub;
  /** The pending ASKs and who waits for each answer. */
  readonly asks: AskBroker;
  /** The home directory sessions are resolved against (`daemon.json`). */
  readonly home: string;
  /** The state root: Guard's own files, which sessions may not touch. */
  readonly stateRoot: string;
  /** This daemon start (D21): what tickets and approvals belong to. */
  readonly epoch: string;
  /** The exec tickets `call.begin` issues and `exec.redeem` trades (D32). */
  readonly tickets: TicketStore;
  /** Whether the sandbox self-check lets shell calls run (B6). */
  readonly sandbox: SandboxGate;
  /** What the kernel sandbox denied each begun shell call (B6). */
  readonly denials: DenialMonitor;
};

/**
 * What a handler knows of the connection a request arrived on. The peer is
 * the kernel's identity from accept time (D24); nothing here comes from a
 * client's own claims.
 */
export type HandlerConnection = {
  readonly role: ProtocolRole;
  readonly peer: PeerIdentity;
  readonly services: DaemonServices;
  /** The store change an approver has reviewed here; dropped on close. */
  readonly review: ReviewSlot;
  /** Send an event to this connection; dropped once it is closing. */
  readonly sendEvent: ({ message }: { readonly message: EventMessage }) => void;
};

/**
 * What a method's handler is called with: the request, narrowed to the
 * method, and the connection it arrived on.
 */
export type HandlerInput<Method extends MethodName> = {
  readonly request: RequestMessage<Method>;
  readonly connection: HandlerConnection;
};

/** The successful response to `request`, with its method's result. */
export function succeeded<Method extends MethodName>({
  request,
  result,
}: {
  readonly request: RequestMessage<Method>;
  readonly result: MethodResult<Method>;
}): ResponseMessage<Method> {
  return {
    type: "response",
    requestId: request.requestId,
    ok: true,
    result,
  };
}

/**
 * A failed response to `request` with one of its method's error codes.
 * Handlers resolve with this for every expected failure and never throw a
 * method's code: a throw is reported as `internal_error`, which is for bugs
 * and unexpected failures.
 */
export function failed<Method extends MethodName>({
  request,
  code,
  message,
}: {
  readonly request: RequestMessage<Method>;
  readonly code: MethodErrorCode<Method>;
  readonly message: string;
}): ResponseMessage<Method> {
  return {
    type: "response",
    requestId: request.requestId,
    ok: false,
    error: { code, message },
  };
}
