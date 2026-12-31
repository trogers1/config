import { expect } from "vitest";
import { readAuditLog } from "../../daemon/auditLog";
import { type Operation } from "../../modules/core.lib";
import { guardLayoutFor } from "../../modules/guardLayout";
import { type MethodName } from "../../modules/protocol.lib";
import { type DevDaemon } from "./devDaemon";
import { requestMessage } from "./protocolSamples";

// The requests that take one call from its decision to its end, and the audit
// records they leave, for the tests of the sandbox around a call.

let nextRequestId = 100;

/** The sample request for `method`, under a request id of its own. */
export const newRequest = <Method extends MethodName>({
  method,
}: {
  readonly method: Method;
}) => requestMessage({ method, requestId: nextRequestId++ });

/** `call.request` for `operation`, which Guard is to run. */
export const callRequest = ({
  callId,
  operation,
}: {
  readonly callId: string;
  readonly operation: Operation;
}) => ({
  ...newRequest({ method: "call.request" }),
  params: { callId, operation, owner: "guard" as const },
});

export const callBegin = ({
  callId,
  operation,
}: {
  readonly callId: string;
  readonly operation: Operation;
}) => ({
  ...newRequest({ method: "call.begin" }),
  params: { callId, operation },
});

export const callFinish = ({
  callId,
  exitCode,
}: {
  readonly callId: string;
  readonly exitCode: number | null;
}) => ({
  ...newRequest({ method: "call.finish" }),
  params: { callId, exitCode },
});

/** Every audit record so far, from a log read without problems. */
export function auditRecords({
  target,
}: {
  readonly target: Pick<DevDaemon, "stateRoot">;
}) {
  const { records, problems } = readAuditLog({
    directory: guardLayoutFor({ stateRoot: target.stateRoot }).auditDirectory,
  });
  expect(problems).toEqual([]);
  return records;
}
