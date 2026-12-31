import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { readAuditLog } from "../daemon/auditLog";
import { defaultLimits, reviewResponseBytes } from "../daemon/limits";
import {
  profileSourceRevision,
  type Operation,
  type ProfileAuthoringDraft,
} from "../modules/core.lib";
import { guardLayoutFor } from "../modules/guardLayout";
import { piRuntimeInputs } from "../modules/piRuntimeInputs";
import {
  charactersPerEntry,
  profileResolutionLimits,
} from "../modules/profileResolutionLimits";
import { builtinPolicyConfig } from "../modules/profiles.lib";
import {
  credentialWaiverReason,
  GuardPathWaiverError,
} from "../modules/protectedPaths";
import { type ProtocolErrorCode } from "../modules/protocol.lib";
import { storeChanged, usableStatus } from "./support/auditedStore";
import { request, type DaemonClient } from "./support/daemonClient";
import {
  addedSessions,
  approverOn,
  connect,
  importSource,
  makeStateRoot,
  registeredWithApprover,
  startApprovingDaemon,
  teamProfile as team,
} from "./support/devDaemon";
import { noAccessMode } from "./support/fileModes";
import {
  draftChange,
  draftTestTimeoutMs,
  open,
  storeHolding,
} from "./support/profileDrafts";
import { promptCopyPath, promptRevision } from "./support/promptFiles";
import { requestMessage } from "./support/protocolSamples";
import { spawnVias, startSessionProcessTree } from "./support/sessionProcess";
import {
  ask,
  commitRequest,
  importRequest,
  openDraftRequest,
  refusedWith,
  restoreRequest,
  review,
  reviewProfileRequest,
  reviewPromptRequest,
  reviewRequest,
} from "./support/storeApprover";

// Creating and editing a profile over the approver's socket: the real daemon
// process, store files and session engines. This process is the approver, and
// the adapter where one is needed. Test doubles: none.

const { defaultProfile } = builtinPolicyConfig({
  runtime: piRuntimeInputs({}),
});
const child = "child";
const denied = { pattern: "ls *", decision: "deny" } as const;
const headerComment = "// The house rules.";
const ruleComment = "// Never deploy from here.";

/** `team`, the default profile, and `child`, which extends it. */
const teamSource = ({
  teamPrompt,
  childPrompt,
}: {
  readonly teamPrompt?: string;
  readonly childPrompt?: string;
} = {}) => {
  const promptLine = (declaredPath: string | undefined) =>
    declaredPath === undefined
      ? ""
      : `"promptFile": ${JSON.stringify(declaredPath)},`;
  return `{
  ${headerComment}
  "defaultProfile": "${team}",
  "profiles": {
    "${team}": {
      "description": "Team",
      ${promptLine(teamPrompt)}
      "extends": ["${defaultProfile}"],
      "tools": {
        "bash": [
          ${ruleComment}
          { "pattern": "deploy *", "decision": "deny" },
        ],
      },
    },
    "${child}": {
      "description": "Child",
      ${promptLine(childPrompt)}
      "extends": ["${team}"],
    },
  },
}
`;
};
const source = teamSource();

/** The draft of `team`, edited to deny `denied` too. */
async function denyingDraft({
  approver,
}: {
  readonly approver: DaemonClient;
}): Promise<ProfileAuthoringDraft> {
  const { draft } = await open({ approver, mode: "edit", profile: team });
  const { definition } = draft;
  return {
    ...draft,
    definition: {
      ...definition,
      tools: {
        ...definition.tools,
        bash: [...(definition.tools?.bash ?? []), denied],
      },
    },
  };
}

describe("creating a profile", { timeout: draftTestTimeoutMs }, () => {
  it("opens a draft that extends the profile, and installs what was reviewed", async () => {
    const { files, approver, installed } = await storeHolding({ source });

    const { draft, revision } = await open({
      approver,
      mode: "create",
      profile: team,
    });
    expect(revision).toBe(profileSourceRevision({ source }));
    // `team` is taken, and no session's directory is known.
    expect(draft).toMatchObject({
      mode: "create",
      name: `${team}-2`,
      definition: { extends: [team] },
    });
    expect(draft.definition).not.toHaveProperty("directoryGlobs");

    const name = "docs";
    const reviewed = await review({
      approver,
      change: draftChange({
        draft: {
          ...draft,
          name,
          definition: { ...draft.definition, description: "Docs" },
        },
      }),
    });
    expect(reviewed).toMatchObject({
      state: usableStatus({ source }),
      baseline: "current",
      profiles: [{ profile: name, change: "added" }],
    });
    // Reviewing changed nothing.
    expect(installed()).toBe(source);

    const message = commitRequest({ review: reviewed });
    expect(await ask({ approver, message })).toMatchObject({
      ok: true,
      result: { revision: reviewed.candidateRevision },
    });

    const updated = installed();
    expect(profileSourceRevision({ source: updated })).toBe(
      reviewed.candidateRevision,
    );
    expect(updated).toContain(headerComment);
    expect(fs.readFileSync(files.profilesBackup, "utf8")).toBe(source);
    expect(await approver.nextFrame()).toStrictEqual(
      storeChanged({ store: usableStatus({ source: updated }) }),
    );
    const { records } = readAuditLog({ directory: files.auditDirectory });
    expect(
      records.filter(({ kind }) => kind === "store.committed"),
    ).toMatchObject([
      {
        revision: reviewed.candidateRevision,
        replacedRevision: profileSourceRevision({ source }),
        attestation: message.params.attestation.kind,
        profile: name,
      },
    ]);
    // The review is spent.
    expect(await ask({ approver, message })).toMatchObject(
      refusedWith({ code: "unknown_review" }),
    );
  });

  it("installs the first profile of a store that has no source yet", async () => {
    const { files, approver, installed } = await storeHolding();
    expect(fs.existsSync(files.profilesFile)).toBe(false);
    const { draft, revision } = await open({
      approver,
      mode: "create",
      profile: defaultProfile,
    });
    expect(revision).toBe(profileSourceRevision({ source: undefined }));
    const name = "docs";

    const reviewed = await review({
      approver,
      change: draftChange({
        draft: {
          ...draft,
          name,
          definition: { ...draft.definition, description: "Docs" },
        },
      }),
    });

    expect(reviewed).toMatchObject({
      state: usableStatus({ source: undefined }),
      profiles: [{ profile: name, change: "added" }],
    });
    expect(
      await ask({ approver, message: commitRequest({ review: reviewed }) }),
    ).toMatchObject({ ok: true });
    expect(profileSourceRevision({ source: installed() })).toBe(
      reviewed.candidateRevision,
    );
    expect(
      await ask({
        approver,
        message: openDraftRequest({ mode: "edit", profile: name }),
      }),
    ).toMatchObject({ ok: true });
  });
});

describe("editing a profile", { timeout: draftTestTimeoutMs }, () => {
  it("lists the profiles that extend it, keeps comments, and is what a live session decides under", async () => {
    const target = await startApprovingDaemon();
    const { stateRoot } = target;
    importSource({ stateRoot, source });
    const { approver, adapter, sessionId } = await registeredWithApprover({
      target,
    });
    const operation = {
      kind: "shell",
      command: "ls -la",
    } as const satisfies Operation;
    const decide = ({ callId }: { readonly callId: string }) =>
      request({
        client: adapter,
        role: "adapter",
        message: {
          ...requestMessage({ method: "call.request", requestId: 1 }),
          params: { callId, operation, owner: "guard" },
        },
      });
    expect(await decide({ callId: "before" })).toMatchObject({
      ok: true,
      result: { decision: "allow" },
    });

    const reviewed = await review({
      approver,
      change: draftChange({ draft: await denyingDraft({ approver }) }),
    });

    expect(reviewed.profiles).toMatchObject([
      { profile: team, inheritedOnly: false, addedRules: 1, removedRules: 0 },
      { profile: child, inheritedOnly: true, addedRules: 1, removedRules: 0 },
    ]);
    expect(reviewed.sessions).toEqual([
      { sessionId, before: team, after: team },
    ]);
    expect(
      await ask({
        approver,
        message: reviewProfileRequest({
          reviewId: reviewed.reviewId,
          profile: child,
        }),
      }),
    ).toMatchObject({
      ok: true,
      result: { rules: [{ section: "tools.bash", added: [{ rule: denied }] }] },
    });

    expect(
      await ask({ approver, message: commitRequest({ review: reviewed }) }),
    ).toMatchObject({ ok: true });

    const updated = fs.readFileSync(
      guardLayoutFor({ stateRoot }).profilesFile,
      "utf8",
    );
    expect(updated).toContain(headerComment);
    expect(updated).toContain(ruleComment);
    expect(await decide({ callId: "after" })).toMatchObject({
      ok: true,
      result: { decision: "deny" },
    });
  });

  it("shows a rename, and that it blocks a child session pinned to the old name", async () => {
    const renamed = "crew";
    const target = await startApprovingDaemon();
    const { stateRoot } = target;
    importSource({ stateRoot, source });
    const approver = await approverOn({ target });
    const tree = startSessionProcessTree({ socketPath: target.requestSocket });
    onTestFinished(() => tree.dispose());
    await tree.register({ path: [], startupCwd: stateRoot });
    const childPath = [
      await tree.spawnChild({ path: [], via: spawnVias.direct }),
    ];
    await tree.register({ path: childPath, startupCwd: stateRoot });
    const [rootId, childId] = (await addedSessions({ approver, count: 2 })).map(
      ({ sessionId }) => sessionId,
    );
    const { draft } = await open({ approver, mode: "edit", profile: team });

    const reviewed = await review({
      approver,
      change: draftChange({ draft: { ...draft, name: renamed } }),
    });

    expect(reviewed.defaultProfile).toEqual({ before: team, after: renamed });
    expect(
      reviewed.profiles.map(({ profile, change }) => ({ profile, change })),
    ).toEqual(
      expect.arrayContaining([
        { profile: renamed, change: "added" },
        { profile: team, change: "removed" },
      ]),
    );
    expect(reviewed.sessions).toEqual([
      { sessionId: rootId, before: team, after: renamed },
      { sessionId: childId, before: team, after: null },
    ]);
    expect(
      await ask({ approver, message: commitRequest({ review: reviewed }) }),
    ).toMatchObject({ ok: true });
    const updated = fs.readFileSync(
      guardLayoutFor({ stateRoot }).profilesFile,
      "utf8",
    );
    expect(updated).toContain(headerComment);
    expect(updated).toContain(ruleComment);
    expect(
      await tree.request({
        path: childPath,
        message: {
          ...requestMessage({ method: "call.request", requestId: 1 }),
          params: {
            callId: "c1",
            operation: { kind: "shell", command: "pwd" },
            owner: "guard",
          },
        },
      }),
    ).toMatchObject({ ok: true, result: { decision: "deny" } });
  });

  it("shows and installs nothing new when the draft is as it was opened", async () => {
    const { approver, installed } = await storeHolding({ source });
    const { draft } = await open({ approver, mode: "edit", profile: team });

    const reviewed = await review({ approver, change: draftChange({ draft }) });

    expect(reviewed).toMatchObject({
      candidateRevision: profileSourceRevision({ source }),
      profiles: [],
    });
    expect(
      await ask({ approver, message: commitRequest({ review: reviewed }) }),
    ).toMatchObject({ ok: true });
    expect(installed()).toBe(source);
  });

  it("counts an added rule that runs unsandboxed", async () => {
    const { approver } = await storeHolding({ source });
    const { draft } = await open({ approver, mode: "edit", profile: team });
    const { definition } = draft;

    const reviewed = await review({
      approver,
      change: draftChange({
        draft: {
          ...draft,
          definition: {
            ...definition,
            tools: {
              ...definition.tools,
              bash: [
                ...(definition.tools?.bash ?? []),
                {
                  pattern: "build",
                  decision: "allow",
                  cwd: "~/work",
                  sandbox: "off",
                },
              ],
            },
          },
        },
      }),
    });

    const unsandboxedRules = { added: 1, removed: 0 };
    expect(reviewed.profiles).toMatchObject([
      { profile: team, unsandboxedRules },
      { profile: child, unsandboxedRules },
    ]);
  });

  it("shows changed directory globs, before and after", async () => {
    const [before, after] = [["~/one"], ["~/two"]];
    const { approver } = await storeHolding({
      source: JSON.stringify({
        profiles: {
          [team]: {
            description: "Team",
            extends: [defaultProfile],
            directoryGlobs: before,
          },
        },
      }),
    });
    const { draft } = await open({ approver, mode: "edit", profile: team });

    const reviewed = await review({
      approver,
      change: draftChange({
        draft: {
          ...draft,
          definition: { ...draft.definition, directoryGlobs: after },
        },
      }),
    });

    expect(reviewed.directoryGlobs).toEqual({
      before: [{ profile: team, directoryGlobs: before }],
      after: [{ profile: team, directoryGlobs: after }],
    });
  });
});

describe("a draft that is refused", { timeout: draftTestTimeoutMs }, () => {
  it.each([
    {
      label: "a built-in, opened to edit",
      params: { mode: "edit", profile: defaultProfile },
      code: "profile_not_editable",
    },
    {
      label: "an unknown profile, opened to edit",
      params: { mode: "edit", profile: "gone" },
      code: "unknown_profile",
    },
    {
      label: "an unknown profile, opened to extend",
      params: { mode: "create", profile: "gone" },
      code: "unknown_profile",
    },
    {
      label: "a name every object has",
      params: { mode: "edit", profile: "constructor" },
      code: "unknown_profile",
    },
  ] as const)("is not opened: $label", async ({ params, code }) => {
    const { approver } = await storeHolding({ source });

    expect(
      await ask({ approver, message: openDraftRequest(params) }),
    ).toMatchObject(refusedWith({ code }));
  });

  it("is not opened when it is too large to come back with a prompt file", async () => {
    const pattern = "d".repeat(charactersPerEntry);
    const { approver } = await storeHolding({
      source: JSON.stringify({
        profiles: {
          [team]: {
            description: "Large",
            extends: [defaultProfile],
            tools: {
              bash: Array.from(
                { length: Math.ceil(reviewResponseBytes / pattern.length) },
                (_unused, index) => ({
                  pattern: `${index}${pattern}`,
                  decision: "deny",
                }),
              ),
            },
          },
        },
      }),
    });

    expect(
      await ask({
        approver,
        message: openDraftRequest({ mode: "edit", profile: team }),
      }),
    ).toMatchObject(refusedWith({ code: "profile_not_editable" }));
  });

  const definition = { description: "Docs", extends: [team] };
  const refusals: {
    readonly label: string;
    readonly draft: ProfileAuthoringDraft;
    readonly code: ProtocolErrorCode;
    /** What the message says, and under which sections. */
    readonly naming: readonly string[];
  }[] = [
    {
      label: "takes a name in use",
      draft: { mode: "create", name: child, definition },
      code: "draft_refused",
      naming: ["general: "],
    },
    {
      label: "has something wrong in two sections",
      draft: {
        mode: "create",
        name: child,
        definition: { ...definition, tools: { bash: [denied, denied] } },
      },
      code: "draft_refused",
      naming: ["general: ", "bash: "],
    },
    {
      label: "extends a profile that does not exist",
      draft: {
        mode: "create",
        name: "docs",
        definition: { ...definition, extends: ["gone"] },
      },
      code: "draft_refused",
      naming: ["composition: ", "gone"],
    },
    {
      label: "extends itself through its child",
      draft: {
        mode: "edit",
        originalName: team,
        name: team,
        definition: { ...definition, extends: [child] },
      },
      code: "draft_refused",
      naming: ["composition: "],
    },
    {
      label: "holds more entries than a profile may",
      draft: {
        mode: "create",
        name: "docs",
        definition: {
          ...definition,
          tools: {
            bash: Array.from(
              { length: profileResolutionLimits.profileEntries + 1 },
              () => ({ pattern: "x", decision: "deny" }),
            ),
          },
        },
      },
      code: "draft_refused",
      naming: ["general: ", String(profileResolutionLimits.profileEntries)],
    },
    {
      label: "edits a profile that does not exist",
      draft: { mode: "edit", originalName: "gone", name: "gone", definition },
      code: "unknown_profile",
      naming: ["gone"],
    },
  ];
  it.each(refusals)(
    "is refused at review, with nothing written or left to commit, when it $label",
    async ({ draft, code, naming }) => {
      const { approver, installed } = await storeHolding({ source });
      const held = await review({
        approver,
        change: draftChange({ draft: await denyingDraft({ approver }) }),
      });

      const answer = await ask({
        approver,
        message: reviewRequest({ change: draftChange({ draft }) }),
      });

      expect(answer).toMatchObject(refusedWith({ code }));
      for (const text of naming) {
        const message: unknown = expect.stringContaining(text);
        expect(answer).toMatchObject({ error: { message } });
      }

      expect(
        await ask({ approver, message: commitRequest({ review: held }) }),
      ).toMatchObject(refusedWith({ code: "unknown_review" }));
      expect(installed()).toBe(source);
    },
  );

  // The draft schema has no built-in's name, so this never reaches the store.
  it("is not a valid message when it edits a built-in", async () => {
    const { approver, installed } = await storeHolding({ source });

    expect(
      await ask({
        approver,
        message: reviewRequest({
          change: draftChange({
            draft: {
              mode: "edit",
              originalName: defaultProfile,
              name: "docs",
              definition,
            },
          }),
        }),
      }),
    ).toMatchObject({
      type: "error",
      error: { code: "invalid_message" satisfies ProtocolErrorCode },
    });
    expect(installed()).toBe(source);
  });

  it("is refused when it waives the kernel's deny of Pi's credentials", async () => {
    // Apart from the state root, all of which is refused as a Guard path.
    const home = makeStateRoot();
    onTestFinished(() => fs.rmSync(home, { recursive: true, force: true }));
    const target = await startApprovingDaemon({ home });
    const { stateRoot } = target;
    importSource({ stateRoot, source });
    const waiver = "~/.pi/agent/auth.json";
    const message: unknown = expect.stringContaining(
      new GuardPathWaiverError({ waiver, reason: credentialWaiverReason })
        .message,
    );

    const answer = await ask({
      approver: await approverOn({ target }),
      message: reviewRequest({
        change: draftChange({
          draft: {
            mode: "create",
            name: "docs",
            definition: {
              ...definition,
              // A waiver must match a protected deny rule to load at all.
              protectedPathRules: [{ pattern: waiver, decision: "deny" }],
              sandbox: { kernelUnenforcedProtectedPaths: [waiver] },
            },
          },
        }),
      }),
    });

    expect(answer).toMatchObject(refusedWith({ code: "draft_refused" }));
    expect(answer).toMatchObject({ error: { message } });
    expect(
      fs.readFileSync(guardLayoutFor({ stateRoot }).profilesFile, "utf8"),
    ).toBe(source);
  });

  it("is refused as a source when it makes one too large to store", async () => {
    const comment = "/**/";
    const padding = " ".repeat(
      defaultLimits.storeSourceBytes -
        Buffer.byteLength(source) -
        comment.length,
    );
    // Full to the last byte, and still loads.
    const { approver, installed } = await storeHolding({
      source: `${source}/*${padding}*/`,
    });
    const before = installed();

    expect(
      await ask({
        approver,
        message: reviewRequest({
          change: draftChange({ draft: await denyingDraft({ approver }) }),
        }),
      }),
    ).toMatchObject(refusedWith({ code: "source_refused" }));
    expect(installed()).toBe(before);
  });

  it("is refused by a failed store, which an import still recovers", async () => {
    const { files, approver, installed } = await storeHolding({ source });
    const draft = await denyingDraft({ approver });
    fs.appendFileSync(files.profilesFile, "\n");
    const unavailable = refusedWith({ code: "store_unavailable" });

    expect(
      await ask({
        approver,
        message: openDraftRequest({ mode: "edit", profile: team }),
      }),
    ).toMatchObject(unavailable);
    expect(
      await ask({
        approver,
        message: reviewRequest({ change: draftChange({ draft }) }),
      }),
    ).toMatchObject(unavailable);

    const reviewed = await review({
      approver,
      change: { kind: "import", source },
    });
    expect(
      await ask({ approver, message: importRequest({ review: reviewed }) }),
    ).toMatchObject({ ok: true });
    expect(installed()).toBe(source);
  });

  it.each(["profile.openDraft", "profile.commit"] as const)(
    "is refused to an adapter: %s",
    async (method) => {
      const target = await startApprovingDaemon();
      const adapter = await connect({ target, role: "adapter" });

      adapter.send({ message: requestMessage({ method, requestId: 1 }) });

      expect(await adapter.nextFrame()).toMatchObject({
        type: "error",
        error: { code: "role_not_allowed" satisfies ProtocolErrorCode },
      });
    },
  );
});

describe(
  "a commit that is not what was reviewed",
  { timeout: draftTestTimeoutMs },
  () => {
    it("is stale once another approver changed the store", async () => {
      const { target, approver, installed } = await storeHolding({ source });
      const reviewed = await review({
        approver,
        change: draftChange({ draft: await denyingDraft({ approver }) }),
      });
      const other = `${source}\n`;
      importSource({ stateRoot: target.stateRoot, source: other });

      expect(
        await ask({ approver, message: commitRequest({ review: reviewed }) }),
      ).toMatchObject(refusedWith({ code: "stale_review" }));
      expect(installed()).toBe(other);
    });

    it("is stale once the source was edited outside Guard", async () => {
      const { files, approver, installed } = await storeHolding({ source });
      const reviewed = await review({
        approver,
        change: draftChange({ draft: await denyingDraft({ approver }) }),
      });
      const edited = `${source}\n`;
      fs.writeFileSync(files.profilesFile, edited);

      expect(
        await ask({ approver, message: commitRequest({ review: reviewed }) }),
      ).toMatchObject(refusedWith({ code: "stale_review" }));
      expect(installed()).toBe(edited);
    });

    it("is stale when it expects a state other than the reviewed one", async () => {
      const { approver, installed } = await storeHolding({ source });
      const reviewed = await review({
        approver,
        change: draftChange({ draft: await denyingDraft({ approver }) }),
      });
      const state = usableStatus({ source: `${source}\n` });

      expect(
        await ask({
          approver,
          message: commitRequest({ review: { ...reviewed, state } }),
        }),
      ).toMatchObject(refusedWith({ code: "stale_review" }));
      expect(installed()).toBe(source);
    });

    it("is refused by the method of another kind of change, both ways", async () => {
      const { approver, target, installed } = await storeHolding({ source });
      const latest = `${source}\n`;
      importSource({ stateRoot: target.stateRoot, source: latest });
      const unknown = refusedWith({ code: "unknown_review" });

      const drafted = await review({
        approver,
        change: draftChange({ draft: await denyingDraft({ approver }) }),
      });
      for (const message of [
        importRequest({ review: drafted }),
        restoreRequest({ review: drafted }),
      ])
        expect(await ask({ approver, message })).toMatchObject(unknown);
      for (const change of [
        { kind: "import", source },
        { kind: "restore" },
      ] as const)
        expect(
          await ask({
            approver,
            message: commitRequest({
              review: await review({ approver, change }),
            }),
          }),
        ).toMatchObject(unknown);
      expect(installed()).toBe(latest);
    });
  },
);

describe("the prompt file of a draft", { timeout: draftTestTimeoutMs }, () => {
  const storedText = "The stored guidance.";
  const newText = "The new guidance.";
  const privateText = "A private file's content.";

  /**
   * A store in which `team` and `child` each declare a prompt file, with its
   * text stored. At `team`'s path is a private file nobody may open; at
   * `child`'s, nothing.
   */
  async function prompted() {
    const directory = makeStateRoot();
    onTestFinished(() =>
      fs.rmSync(directory, { recursive: true, force: true }),
    );
    const [teamPrompt, childPrompt] = ["team.md", "child.md"].map((name) =>
      path.join(directory, name),
    );
    fs.writeFileSync(teamPrompt, privateText);
    fs.chmodSync(teamPrompt, noAccessMode);
    const childText = "The child's guidance.";
    const holding = await storeHolding({
      source: teamSource({ teamPrompt, childPrompt }),
      prompts: [
        { declaredPath: teamPrompt, content: storedText },
        { declaredPath: childPrompt, content: childText },
      ],
    });
    return {
      ...holding,
      directory,
      teamPrompt,
      childPrompt,
      childText,
      copyOf: ({ content }: { readonly content: string }) =>
        promptCopyPath({ layout: holding.files, content }),
    };
  }

  it.each([
    { label: "keeps the stored text when none is given", given: undefined },
    { label: "takes the text given", given: newText },
  ])(
    "$label, and shows it, leaving other profiles' alone and opening no declared path",
    async ({ given }) => {
      const { approver, files, teamPrompt, childPrompt, childText, directory } =
        await prompted();
      const after = given ?? storedText;

      const reviewed = await review({
        approver,
        change: draftChange({
          draft: await denyingDraft({ approver }),
          prompts:
            given === undefined
              ? []
              : [{ declaredPath: teamPrompt, content: given }],
        }),
      });

      expect(reviewed.prompts).toEqual(
        expect.arrayContaining([
          {
            declaredPath: teamPrompt,
            change: given === undefined ? "unchanged" : "changed",
            missing: false,
          },
          { declaredPath: childPrompt, change: "unchanged", missing: false },
        ]),
      );
      expect(
        await ask({
          approver,
          message: reviewPromptRequest({
            reviewId: reviewed.reviewId,
            declaredPath: teamPrompt,
          }),
        }),
      ).toMatchObject({ ok: true, result: { before: storedText, after } });
      expect(
        await ask({ approver, message: commitRequest({ review: reviewed }) }),
      ).toMatchObject({ ok: true });

      const { records } = readAuditLog({ directory: files.auditDirectory });
      const recorded: unknown = expect.arrayContaining([
        {
          declaredPath: teamPrompt,
          revision: promptRevision({ content: after }),
        },
        {
          declaredPath: childPrompt,
          revision: promptRevision({ content: childText }),
        },
      ]);
      expect(
        records.filter(({ kind }) => kind === "store.committed"),
      ).toMatchObject([{ prompts: recorded }]);
      expect(JSON.stringify(records)).not.toContain(after);
      expect(fs.readdirSync(directory)).toEqual([path.basename(teamPrompt)]);
      // The next review reads back what is stored now.
      const { reviewId } = await review({
        approver,
        change: draftChange({
          draft: (await open({ approver, mode: "edit", profile: team })).draft,
        }),
      });
      for (const { declaredPath, before } of [
        { declaredPath: teamPrompt, before: after },
        { declaredPath: childPrompt, before: childText },
      ])
        expect(
          await ask({
            approver,
            message: reviewPromptRequest({ reviewId, declaredPath }),
          }),
        ).toMatchObject({ ok: true, result: { before, after: before } });
    },
  );

  it("needs text when the stored copy is unusable, which a given one repairs", async () => {
    const { approver, teamPrompt, copyOf } = await prompted();
    fs.rmSync(copyOf({ content: storedText }));
    const draft = await denyingDraft({ approver });

    expect(
      await ask({
        approver,
        message: reviewRequest({ change: draftChange({ draft }) }),
      }),
    ).toMatchObject(refusedWith({ code: "prompt_missing" }));

    const reviewed = await review({
      approver,
      change: draftChange({
        draft,
        prompts: [{ declaredPath: teamPrompt, content: newText }],
      }),
    });
    expect(reviewed.prompts).toContainEqual({
      declaredPath: teamPrompt,
      change: "added",
      missing: false,
    });
    expect(
      await ask({ approver, message: commitRequest({ review: reviewed }) }),
    ).toMatchObject({ ok: true });
    expect(fs.readFileSync(copyOf({ content: newText }), "utf8")).toBe(newText);
  });

  it("changes for both profiles that declare one path", async () => {
    const shared = "/declared/shared.md";
    const { approver } = await storeHolding({
      source: teamSource({ teamPrompt: shared, childPrompt: shared }),
      prompts: [{ declaredPath: shared, content: storedText }],
    });

    const reviewed = await review({
      approver,
      change: draftChange({
        draft: (await open({ approver, mode: "edit", profile: team })).draft,
        prompts: [{ declaredPath: shared, content: newText }],
      }),
    });

    expect(reviewed.prompts).toEqual([
      { declaredPath: shared, change: "changed", missing: false },
    ]);
    expect(reviewed.promptFiles).toEqual(
      expect.arrayContaining([
        { profile: team, declaredPath: shared },
        { profile: child, declaredPath: shared },
      ]),
    );
    expect(
      await ask({ approver, message: commitRequest({ review: reviewed }) }),
    ).toMatchObject({ ok: true });
  });

  it("is shown as removed when the draft no longer declares it, and kept for the backup", async () => {
    const { approver, teamPrompt, copyOf } = await prompted();
    const { draft } = await open({ approver, mode: "edit", profile: team });

    const reviewed = await review({
      approver,
      change: draftChange({
        draft: {
          ...draft,
          definition: { ...draft.definition, promptFile: undefined },
        },
      }),
    });

    expect(reviewed.prompts).toContainEqual({
      declaredPath: teamPrompt,
      change: "removed",
      missing: false,
    });
    expect(
      await ask({ approver, message: commitRequest({ review: reviewed }) }),
    ).toMatchObject({ ok: true });
    expect(
      (await open({ approver, mode: "edit", profile: team })).draft.definition,
    ).not.toHaveProperty("promptFile");
    expect(fs.existsSync(copyOf({ content: storedText }))).toBe(true);
  });

  it("keeps its stored text through a rename that gives none", async () => {
    const { approver, teamPrompt, copyOf } = await prompted();
    const { draft } = await open({ approver, mode: "edit", profile: team });
    const name = "crew";

    const reviewed = await review({
      approver,
      change: draftChange({ draft: { ...draft, name } }),
    });

    expect(reviewed.prompts).toContainEqual({
      declaredPath: teamPrompt,
      change: "unchanged",
      missing: false,
    });
    expect(reviewed.promptFiles).toContainEqual({
      profile: name,
      declaredPath: teamPrompt,
    });
    expect(
      await ask({ approver, message: commitRequest({ review: reviewed }) }),
    ).toMatchObject({ ok: true });
    expect(fs.readFileSync(copyOf({ content: storedText }), "utf8")).toBe(
      storedText,
    );
  });

  it("needs text when a new path is declared, and creates no file there", async () => {
    const { approver, directory } = await prompted();
    const declaredPath = path.join(directory, "docs.md");
    const { draft: opened } = await open({
      approver,
      mode: "create",
      profile: team,
    });
    const draft = {
      ...opened,
      definition: {
        ...opened.definition,
        description: "Docs",
        promptFile: declaredPath,
      },
    };

    expect(
      await ask({
        approver,
        message: reviewRequest({ change: draftChange({ draft }) }),
      }),
    ).toMatchObject(refusedWith({ code: "prompt_missing" }));
    const reviewed = await review({
      approver,
      change: draftChange({
        draft,
        prompts: [{ declaredPath, content: newText }],
      }),
    });
    expect(
      await ask({ approver, message: commitRequest({ review: reviewed }) }),
    ).toMatchObject({ ok: true });

    expect(fs.existsSync(declaredPath)).toBe(false);
  });

  it("lists another profile's unusable copy as missing, and does not block the edit", async () => {
    const { approver, childPrompt, childText, copyOf } = await prompted();
    fs.rmSync(copyOf({ content: childText }));

    const reviewed = await review({
      approver,
      change: draftChange({ draft: await denyingDraft({ approver }) }),
    });

    expect(reviewed.prompts).toContainEqual({
      declaredPath: childPrompt,
      change: "unchanged",
      missing: true,
    });
    expect(
      await ask({ approver, message: commitRequest({ review: reviewed }) }),
    ).toMatchObject({ ok: true });
  });

  it("refuses text for a path the draft's own profile does not declare", async () => {
    const { approver, childPrompt } = await prompted();

    expect(
      await ask({
        approver,
        message: reviewRequest({
          change: draftChange({
            draft: await denyingDraft({ approver }),
            prompts: [{ declaredPath: childPrompt, content: newText }],
          }),
        }),
      }),
    ).toMatchObject(refusedWith({ code: "prompt_refused" }));
  });

  it("makes the review stale when a stored copy changed after it", async () => {
    const { approver, installed, childText, copyOf } = await prompted();
    const before = installed();
    const reviewed = await review({
      approver,
      change: draftChange({ draft: await denyingDraft({ approver }) }),
    });
    fs.writeFileSync(copyOf({ content: childText }), "Other");

    expect(
      await ask({ approver, message: commitRequest({ review: reviewed }) }),
    ).toMatchObject(refusedWith({ code: "stale_review" }));
    expect(installed()).toBe(before);
  });
});
