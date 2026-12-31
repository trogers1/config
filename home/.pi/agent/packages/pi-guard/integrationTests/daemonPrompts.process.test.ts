import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { type PromptContent } from "../daemon/promptStore";
import { guardPromptLines } from "../modules/engine.lib";
import { guardLayoutFor } from "../modules/guardLayout";
import { piRuntimeInputs } from "../modules/piRuntimeInputs";
import { maximumPromptFileBytes } from "../modules/profilePromptFile";
import { parseMessage } from "../modules/protocol.lib";
import {
  approverSnapshot,
  request,
  type DaemonClient,
} from "./support/daemonClient";
import {
  connect,
  importSource,
  registeredWithApprover,
  startApprovingDaemon,
  teamPolicySource,
  type DevDaemon,
} from "./support/devDaemon";
import {
  promptCopyPath,
  shippedPromptFile,
  sourceDeclaring,
} from "./support/promptFiles";
import { requestMessage } from "./support/protocolSamples";
import {
  ask,
  importRequest,
  restoreRequest,
  review,
  reviewPromptRequest,
  reviewRequest,
} from "./support/storeApprover";

// Prompt files from an approver's review to a session's prompt section,
// through the real daemon process, real sockets and a real store on disk.
// Test doubles: none.

const firstText = "The first guidance.";
const secondText = "The second guidance.";
const privateText = "A private file's content.";

/** An approver, a registered session, and a file the team declares. */
async function promptedDaemon() {
  const daemon = await startApprovingDaemon();
  const { stateRoot } = daemon;
  const declaredPath = path.join(stateRoot, "team.md");
  fs.writeFileSync(declaredPath, privateText);
  const source = teamPolicySource({
    directory: stateRoot,
    promptFile: declaredPath,
  });
  const guidance = ({ content }: Pick<PromptContent, "content">) => [
    { declaredPath, content },
  ];
  return {
    daemon,
    declaredPath,
    source,
    guidance,
    layout: guardLayoutFor({ stateRoot }),
  };
}

const approverOn = async ({ target }: { readonly target: DevDaemon }) => {
  const approver = await connect({ target, role: "approver" });
  return { approver, snapshot: await approverSnapshot({ approver }) };
};

/** A frame an approver was sent, checked against the protocol. */
const approverMessage = ({
  unverifiedMessage,
}: {
  readonly unverifiedMessage: unknown;
}) =>
  parseMessage({
    direction: "fromDaemon",
    role: "approver",
    unverifiedMessage,
    outstandingRequests: new Map(),
  });

/** The session's prompt section, from a request that must succeed. */
async function promptSection({ adapter }: { readonly adapter: DaemonClient }) {
  const answer = await request({
    client: adapter,
    role: "adapter",
    message: requestMessage({ method: "session.prompt", requestId: 1 }),
  });
  if (
    answer.type !== "response" ||
    !answer.ok ||
    !("promptSection" in answer.result)
  )
    throw new Error(`Not a prompt section: ${JSON.stringify(answer)}`);
  return answer.result.promptSection;
}

describe("session.prompt", () => {
  it("serves the text that was reviewed, never the file at the declared path", async () => {
    const { daemon, source, guidance } = await promptedDaemon();
    const { adapter } = await registeredWithApprover({ target: daemon });
    const { approver } = await approverOn({ target: daemon });
    const reviewed = await review({
      approver,
      change: {
        kind: "import",
        source,
        prompts: guidance({ content: firstText }),
      },
    });
    expect(
      await ask({ approver, message: importRequest({ review: reviewed }) }),
    ).toMatchObject({ ok: true });

    const section = await promptSection({ adapter });

    expect(section).toContain(firstText);
    expect(section).not.toContain(privateText);
  });

  it("still serves a prompt file shipped with the package, which no import carries", async () => {
    const daemon = await startApprovingDaemon();
    const { profile, shippedPath } = shippedPromptFile({
      runtime: piRuntimeInputs({}),
    });
    importSource({
      stateRoot: daemon.stateRoot,
      source: JSON.stringify({ defaultProfile: profile, profiles: {} }),
    });
    const { adapter } = await registeredWithApprover({ target: daemon });
    const shipped = fs.readFileSync(
      path.resolve(import.meta.dirname, "..", shippedPath),
      "utf8",
    );

    expect(await promptSection({ adapter })).toContain(shipped.trim());
  });

  it("tells approvers which session's prompt file is unavailable, when that changes, and the adapter nothing more", async () => {
    const { daemon, source, guidance, declaredPath, layout } =
      await promptedDaemon();
    const { stateRoot } = daemon;
    const prompts = guidance({ content: firstText });
    importSource({ stateRoot, source, prompts });
    const { approver, adapter, sessionId } = await registeredWithApprover({
      target: daemon,
    });
    expect(await promptSection({ adapter })).toContain(firstText);
    /** What the approver was sent since the last time, and each session told of. */
    const takeUpdates = () => {
      const frames = approver.takeQueued();
      const sessions = frames.flatMap((unverifiedMessage) => {
        const message = approverMessage({ unverifiedMessage });
        if (message.type !== "event" || message.event !== "session.updated")
          return [];
        const { session } = message.data;
        return [
          {
            sessionId: session.sessionId,
            promptUnavailable: session.promptUnavailable,
          },
        ];
      });
      return { frames, sessions };
    };
    takeUpdates();
    fs.writeFileSync(
      promptCopyPath({ layout, content: firstText }),
      "Unreviewed text",
    );

    const sections = [
      await promptSection({ adapter }),
      await promptSection({ adapter }),
    ];

    for (const section of sections) {
      expect(section).toContain(guardPromptLines.promptFileUnavailable);
      expect(section).not.toContain("Unreviewed text");
      expect(section).not.toContain(declaredPath);
    }
    // A new approver's snapshot is sent after anything the first was.
    const later = await approverOn({ target: daemon });
    expect(later.snapshot.sessions).toMatchObject([
      { sessionId, promptUnavailable: true },
    ]);
    const { frames, sessions } = takeUpdates();
    expect(sessions).toEqual([{ sessionId, promptUnavailable: true }]);
    expect(JSON.stringify(frames)).not.toContain(declaredPath);
    expect(adapter.takeQueued()).toEqual([]);

    importSource({ stateRoot, source, prompts });
    expect(await promptSection({ adapter })).toContain(firstText);
    await approverOn({ target: daemon });
    expect(takeUpdates().sessions).toEqual([
      { sessionId, promptUnavailable: false },
    ]);
    expect(adapter.takeQueued()).toEqual([]);
  });
});

describe("store.review of prompt files", () => {
  it("refuses an import that carries no text for a declared path", async () => {
    const { daemon, source } = await promptedDaemon();
    const { approver } = await approverOn({ target: daemon });

    expect(
      await ask({
        approver,
        message: reviewRequest({ change: { kind: "import", source } }),
      }),
    ).toMatchObject({ ok: false, error: { code: "prompt_missing" } });
  });

  it("refuses text for a path the source does not declare, and holds nothing to commit", async () => {
    const { daemon, source, guidance } = await promptedDaemon();
    const { approver } = await approverOn({ target: daemon });
    const prompts = guidance({ content: firstText });
    const held = await review({
      approver,
      change: { kind: "import", source, prompts },
    });

    expect(
      await ask({
        approver,
        message: reviewRequest({
          change: {
            kind: "import",
            source,
            prompts: [...prompts, { declaredPath: "/other.md", content: "" }],
          },
        }),
      }),
    ).toMatchObject({ ok: false, error: { code: "prompt_refused" } });

    expect(
      await ask({ approver, message: importRequest({ review: held }) }),
    ).toMatchObject({ ok: false, error: { code: "unknown_review" } });
  });

  it("lists each prompt file as added, changed, removed or unchanged, and shows both texts in full", async () => {
    const { daemon } = await promptedDaemon();
    const { stateRoot } = daemon;
    const [kept, edited, dropped, fresh] = [
      "/kept.md",
      "/edited.md",
      "/dropped.md",
      "/fresh.md",
    ];
    importSource({
      stateRoot,
      source: sourceDeclaring({ paths: [kept, edited, dropped] }),
      prompts: [
        { declaredPath: kept, content: firstText },
        { declaredPath: edited, content: firstText },
        { declaredPath: dropped, content: firstText },
      ],
    });
    const { approver } = await approverOn({ target: daemon });

    const { reviewId, prompts } = await review({
      approver,
      change: {
        kind: "import",
        source: sourceDeclaring({ paths: [kept, edited, fresh] }),
        prompts: [
          { declaredPath: kept, content: firstText },
          { declaredPath: edited, content: secondText },
          { declaredPath: fresh, content: secondText },
        ],
      },
    });

    const expected = [
      {
        declaredPath: kept,
        change: "unchanged",
        before: firstText,
        after: firstText,
      },
      {
        declaredPath: edited,
        change: "changed",
        before: firstText,
        after: secondText,
      },
      {
        declaredPath: dropped,
        change: "removed",
        before: firstText,
        after: null,
      },
      {
        declaredPath: fresh,
        change: "added",
        before: null,
        after: secondText,
      },
    ] as const;
    expect(prompts).toHaveLength(expected.length);
    for (const { declaredPath, change, before, after } of expected) {
      expect(prompts).toContainEqual({ declaredPath, change, missing: false });
      expect(
        await ask({
          approver,
          message: reviewPromptRequest({ reviewId, declaredPath }),
        }),
      ).toMatchObject({ ok: true, result: { declaredPath, before, after } });
    }
    for (const declaredPath of ["__proto__", "/./kept.md"])
      expect(
        await ask({
          approver,
          message: reviewPromptRequest({ reviewId, declaredPath }),
        }),
      ).toMatchObject({ ok: false, error: { code: "unknown_review" } });
  });

  it("shows a change to the largest prompt file in full", async () => {
    const { daemon, source, guidance } = await promptedDaemon();
    const [before, after] = ["a", "b"].map((letter) =>
      letter.repeat(maximumPromptFileBytes),
    );
    importSource({
      stateRoot: daemon.stateRoot,
      source,
      prompts: guidance({ content: before }),
    });
    const { approver } = await approverOn({ target: daemon });

    const {
      reviewId,
      prompts: [{ declaredPath }],
    } = await review({
      approver,
      change: { kind: "import", source, prompts: guidance({ content: after }) },
    });

    const answer = await ask({
      approver,
      message: reviewPromptRequest({ reviewId, declaredPath }),
    });
    expect(answer).toMatchObject({ ok: true, result: { before, after } });
  });

  it("refuses a change it cannot show in full, and installs nothing", async () => {
    const { daemon, source, guidance, layout } = await promptedDaemon();
    // JSON writes each quote as two bytes, so the two sides are over budget.
    const quotes = '"'.repeat(maximumPromptFileBytes);
    importSource({
      stateRoot: daemon.stateRoot,
      source,
      prompts: guidance({ content: quotes }),
    });
    const { approver } = await approverOn({ target: daemon });
    const replacement = quotes.replace('"', "'");

    expect(
      await ask({
        approver,
        message: reviewRequest({
          change: {
            kind: "import",
            source,
            prompts: guidance({ content: replacement }),
          },
        }),
      }),
    ).toMatchObject({ ok: false, error: { code: "review_too_large" } });
    expect(
      fs.existsSync(promptCopyPath({ layout, content: replacement })),
    ).toBe(false);
  });

  it("lists what a restore would leave missing, and does not block it", async () => {
    const { daemon, source, guidance, declaredPath, layout } =
      await promptedDaemon();
    const { stateRoot } = daemon;
    importSource({
      stateRoot,
      source,
      prompts: guidance({ content: firstText }),
    });
    importSource({ stateRoot, source: teamPolicySource() });
    fs.rmSync(promptCopyPath({ layout, content: firstText }));
    const { approver } = await approverOn({ target: daemon });

    const reviewed = await review({ approver, change: { kind: "restore" } });

    expect(reviewed.prompts).toEqual([
      { declaredPath, change: "unchanged", missing: true },
    ]);
    expect(
      await ask({ approver, message: restoreRequest({ review: reviewed }) }),
    ).toMatchObject({ ok: true });
    expect(fs.readFileSync(layout.profilesFile, "utf8")).toBe(source);
  });
});

describe("store.import of a prompt file alone", () => {
  /** The store holds the first text, and a change to the second is reviewed. */
  async function reviewedPromptChange() {
    const prompted = await promptedDaemon();
    const { daemon, source, guidance } = prompted;
    importSource({
      stateRoot: daemon.stateRoot,
      source,
      prompts: guidance({ content: firstText }),
    });
    const { adapter } = await registeredWithApprover({ target: daemon });
    const { approver } = await approverOn({ target: daemon });
    const reviewed = await review({
      approver,
      change: {
        kind: "import",
        source,
        prompts: guidance({ content: secondText }),
      },
    });
    const commit = () =>
      ask({ approver, message: importRequest({ review: reviewed }) });
    return { ...prompted, adapter, reviewed, commit };
  }

  it("lists no changed profile, and gives a live session the new text", async () => {
    const { adapter, reviewed, commit } = await reviewedPromptChange();
    expect(await promptSection({ adapter })).toContain(firstText);
    expect(reviewed.profiles).toEqual([]);

    expect(await commit()).toMatchObject({ ok: true });

    const section = await promptSection({ adapter });
    expect(section).toContain(secondText);
    expect(section).not.toContain(firstText);
  });

  it("sends no store.changed to other approvers, as the store's revision is the same", async () => {
    const { daemon, commit } = await reviewedPromptChange();
    const { approver: other } = await approverOn({ target: daemon });

    expect(await commit()).toMatchObject({ ok: true });

    // A new approver's snapshot is sent after anything the other was.
    await approverOn({ target: daemon });
    const events = other.takeQueued().flatMap((unverifiedMessage) => {
      const message = approverMessage({ unverifiedMessage });
      return message.type === "event" ? [message.event] : [];
    });
    expect(events).not.toContain("store.changed");
  });

  it("is stale once the stored prompt file changed after the review", async () => {
    const { layout, commit } = await reviewedPromptChange();
    fs.writeFileSync(promptCopyPath({ layout, content: firstText }), "Other");

    expect(await commit()).toMatchObject({
      ok: false,
      error: { code: "stale_review" },
    });

    expect(fs.existsSync(promptCopyPath({ layout, content: secondText }))).toBe(
      false,
    );
  });
});
