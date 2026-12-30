import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { searchToolBlockedReason, type Operation } from "../modules/core.lib";
import { guardPromptLines } from "../modules/engine.lib";
import { guardLayoutFor } from "../modules/guardLayout";
import { type RequestMessage } from "../modules/protocol.lib";
import { request, type DaemonClient } from "./support/daemonClient";
import {
  connect,
  importSource,
  startTestDaemon,
  teamPolicySource,
  teamProfile,
  type DevDaemon,
} from "./support/devDaemon";
import { requestMessage } from "./support/protocolSamples";

// `session.prompt` and `session.explain` through the real daemon process,
// real sockets, the session's real engine and a real store on disk. Test
// doubles: none. The profile source is imported through the daemon's store.

/** The adapter requests these tests send. */
type SentRequest =
  | RequestMessage<"session.register">
  | RequestMessage<"session.prompt">
  | RequestMessage<"session.explain">;

let daemon: DevDaemon;
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

function projectDirectory(): string {
  const directory = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "pg-queries-")),
  );
  directories.push(directory);
  return directory;
}

const adapter = () => connect({ target: daemon, role: "adapter" });

/** Send `message` and parse the answer under the protocol's own rules. */
const ask = ({
  client,
  message,
}: {
  readonly client: DaemonClient;
  readonly message: SentRequest;
}) => request({ client, role: "adapter", message });

/** A session registered on a fresh connection, in a project the team profile covers. */
async function teamSession() {
  daemon = await startTestDaemon();
  const project = projectDirectory();
  importSource({
    stateRoot: daemon.stateRoot,
    source: teamPolicySource({ directory: project }),
  });
  const client = await adapter();
  const sample = requestMessage({ method: "session.register", requestId: 0 });
  expect(
    await ask({
      client,
      message: { ...sample, params: { ...sample.params, startupCwd: project } },
    }),
  ).toMatchObject({ ok: true, result: { profile: teamProfile } });
  return { client, project };
}

const prompt = ({ client }: { readonly client: DaemonClient }) =>
  ask({
    client,
    message: requestMessage({ method: "session.prompt", requestId: 1 }),
  });

function explain({
  client,
  operation,
}: {
  readonly client: DaemonClient;
  readonly operation: Operation;
}) {
  return ask({
    client,
    message: {
      ...requestMessage({ method: "session.explain", requestId: 1 }),
      params: { operation },
    },
  });
}

/** The text of a successful answer, or a throw naming what came instead. */
function answerText({
  response,
}: {
  readonly response: Awaited<ReturnType<typeof ask>>;
}): string {
  if (response.type !== "response" || !response.ok)
    throw new Error(`Not a successful response: ${JSON.stringify(response)}`);
  const { result } = response;
  if ("promptSection" in result) return result.promptSection;
  if ("explanation" in result) return result.explanation;
  throw new Error(`Not a prompt or explain result: ${JSON.stringify(result)}`);
}

describe("session.prompt", () => {
  it("answers the prompt section of the profile the daemon chose, with its spec-only sandbox", async () => {
    const { client } = await teamSession();

    const section = answerText({ response: await prompt({ client }) });

    const [header, searchTool, sandbox] = section.split("\n\n");
    expect(header).toBe(
      guardPromptLines.activeProfile({ profile: teamProfile }),
    );
    expect(searchTool).toBe(guardPromptLines.searchTool);
    expect(sandbox).toContain("kernel sandbox (guard-exec)");
  });

  it("answers unknown_session on a connection that registered no session", async () => {
    await teamSession();
    const other = await adapter();

    expect(await prompt({ client: other })).toMatchObject({
      ok: false,
      error: { code: "unknown_session" },
    });
  });
});

describe("session.explain", () => {
  it("explains a read in the session root as allowed under the session profile", async () => {
    const { client, project } = await teamSession();
    const file = path.join(project, "notes.txt");

    const explanation = answerText({
      response: await explain({
        client,
        operation: { kind: "path", context: "read", path: file },
      }),
    });

    expect(explanation.split("\n")).toEqual(
      expect.arrayContaining([
        `Profile: ${teamProfile}`,
        "Tool: read",
        `Input: ${file}`,
        "Decision: allow",
      ]),
    );
  });

  it("explains a write to the daemon's own state as denied", async () => {
    const { client } = await teamSession();
    const { profilesFile } = guardLayoutFor({ stateRoot: daemon.stateRoot });

    const explanation = answerText({
      response: await explain({
        client,
        operation: { kind: "path", context: "write", path: profilesFile },
      }),
    });

    expect(explanation.split("\n")).toEqual(
      expect.arrayContaining(["Tool: write", "Decision: deny"]),
    );
  });

  it("explains a shell operation as the Bash gate decides its command", async () => {
    const { client } = await teamSession();

    const explanation = answerText({
      response: await explain({
        client,
        operation: { kind: "shell", command: "git status" },
      }),
    });

    expect(explanation.split("\n")).toEqual(
      expect.arrayContaining(["Tool: bash", "Input: git status"]),
    );
  });

  it("explains Pi's search tool as denied, naming why", async () => {
    const { client, project } = await teamSession();

    const explanation = answerText({
      response: await explain({
        client,
        operation: { kind: "search", path: project },
      }),
    });

    expect(explanation.split("\n")).toEqual(
      expect.arrayContaining(["Decision: deny"]),
    );
    expect(explanation).toContain(searchToolBlockedReason);
  });

  it("explains an operation kind the daemon does not decide as denied", async () => {
    const { client } = await teamSession();

    const explanation = answerText({
      response: await explain({
        client,
        operation: { kind: "networkFetch", url: "https://example.com" },
      }),
    });

    expect(explanation).toContain("does not decide networkFetch operations");
    expect(explanation).toContain("denied");
  });

  it("answers unknown_session on a connection that registered no session", async () => {
    await teamSession();
    const other = await adapter();

    expect(
      await explain({
        client: other,
        operation: { kind: "shell", command: "git status" },
      }),
    ).toMatchObject({ ok: false, error: { code: "unknown_session" } });
  });
});
