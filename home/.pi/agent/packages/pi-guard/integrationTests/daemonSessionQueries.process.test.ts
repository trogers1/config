import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { privateFileMode } from "../daemon/durableFiles";
import { promptFileUnavailableCode } from "../daemon/sessionEngine";
import { searchToolBlockedReason, type Operation } from "../modules/core.lib";
import { guardPromptLines } from "../modules/engine.lib";
import { guardLayoutFor } from "../modules/guardLayout";
import { maximumPromptFileBytes } from "../modules/profilePromptFile";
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
import { eventually } from "./support/eventually";
import { promptCopyPath } from "./support/promptFiles";
import { requestMessage } from "./support/protocolSamples";

// `session.prompt` and `session.explain` through the real daemon process,
// real sockets, the session's real engine and a real store on disk. Test
// doubles: none. The profile source is imported through the daemon's store.

/** The adapter requests these tests send. */
type SentRequest =
  | RequestMessage<"session.register">
  | RequestMessage<"session.prompt">
  | RequestMessage<"session.explain">
  | RequestMessage<"call.request">;

/** The prompt file the profile declares, which need not exist, and its text. */
const promptFile = "/team/guidance.md";
const guidance = "The team's own guidance.";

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

/**
 * A session registered on a fresh connection, in a project the team profile
 * covers; `prompted`, the profile declares `promptFile`, imported with
 * `guidance` as its text. `copy` is where the store keeps that text.
 */
async function teamSession({
  prompted = false,
}: { readonly prompted?: boolean } = {}) {
  daemon = await startTestDaemon();
  const project = projectDirectory();
  importSource({
    stateRoot: daemon.stateRoot,
    source: teamPolicySource({
      directory: project,
      ...(prompted ? { promptFile } : {}),
    }),
    prompts: prompted ? [{ declaredPath: promptFile, content: guidance }] : [],
  });
  const client = await adapter();
  const sample = requestMessage({ method: "session.register", requestId: 0 });
  expect(
    await ask({
      client,
      message: { ...sample, params: { ...sample.params, startupCwd: project } },
    }),
  ).toMatchObject({ ok: true, result: { profile: teamProfile } });
  const copy = promptCopyPath({
    layout: guardLayoutFor({ stateRoot: daemon.stateRoot }),
    content: guidance,
  });
  return { client, project, copy };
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

  it.each<{
    readonly problem: string;
    readonly breakCopy: (options: { readonly copy: string }) => void;
  }>([
    {
      problem: "missing",
      breakCopy: ({ copy }) => fs.rmSync(copy),
    },
    {
      problem: "oversized",
      breakCopy: ({ copy }) =>
        fs.writeFileSync(copy, "x".repeat(maximumPromptFileBytes + 1)),
    },
    {
      problem: "not UTF-8",
      breakCopy: ({ copy }) => fs.writeFileSync(copy, Buffer.from([0xff])),
    },
    {
      problem: "unreadable",
      breakCopy: ({ copy }) => fs.chmodSync(copy, 0o000),
    },
  ])(
    "says only that the prompt file is unavailable when it is $problem, logs why, and keeps the session",
    async ({ breakCopy }) => {
      const { client, project, copy } = await teamSession({ prompted: true });
      const intact = answerText({ response: await prompt({ client }) });
      expect(intact).toContain(guidance);
      breakCopy({ copy });

      const section = answerText({ response: await prompt({ client }) });

      // The rest of the section as it was, and nothing else about the file.
      expect(section).toBe(
        intact.replace(guidance, guardPromptLines.promptFileUnavailable),
      );
      const logged = await eventually({
        description: "the prompt file failure's log line",
        probe: () =>
          Promise.resolve(
            daemon
              .lifecycleEvents()
              .find(({ code }) => code === promptFileUnavailableCode),
          ),
      });
      expect(logged.detail).toContain(promptFile);
      expect(
        await ask({
          client,
          message: {
            ...requestMessage({ method: "call.request", requestId: 2 }),
            params: {
              callId: "c1",
              operation: {
                kind: "path",
                context: "read",
                path: path.join(project, "notes.txt"),
              },
              owner: "guard",
            },
          },
        }),
      ).toMatchObject({
        ok: true,
        result: { state: "decided", decision: "allow" },
      });
    },
  );

  it("logs an unavailable prompt file once until it is read again", async () => {
    const { client, copy } = await teamSession({ prompted: true });
    fs.rmSync(copy);
    const promptWhileMissing = async () =>
      expect(answerText({ response: await prompt({ client }) })).toContain(
        guardPromptLines.promptFileUnavailable,
      );

    await promptWhileMissing();
    await promptWhileMissing();
    fs.writeFileSync(copy, guidance, { mode: privateFileMode });
    expect(answerText({ response: await prompt({ client }) })).toContain(
      guidance,
    );
    fs.rmSync(copy);
    await promptWhileMissing();
    await promptWhileMissing();

    // Stopped, so everything it logged has been read.
    await daemon.stop();
    expect(
      daemon
        .lifecycleEvents()
        .filter(({ code }) => code === promptFileUnavailableCode),
    ).toHaveLength(2);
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
