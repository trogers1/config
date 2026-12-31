import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { readAuditLog } from "../daemon/auditLog";
import { storeManifestVersion } from "../daemon/guardStore";
import { GuardStoreSourceNotWellFormedError } from "../daemon/guardStoreErrors";
import { privateFileMode } from "../daemon/durableFiles";
import { maxStoreErrorTextLength, reviewResponseBytes } from "../daemon/limits";
import { profileSourceRevision, type Operation } from "../modules/core.lib";
import { missingProfileMessage } from "../modules/engine.lib";
import { guardLayoutFor } from "../modules/guardLayout";
import { piRuntimeInputs } from "../modules/piRuntimeInputs";
import {
  parseOrThrow,
  policyReferencePrefix,
  type ProfileConfigProfile,
} from "../modules/policyHelpers";
import {
  charactersPerEntry,
  profileResolutionLimits,
} from "../modules/profileResolutionLimits";
import { builtinPolicyConfig } from "../modules/profiles.lib";
import {
  protocolMethods,
  type ProtocolErrorCode,
  type ReplacedSource,
  type StoreFailureCode,
} from "../modules/protocol.lib";
import {
  storeChanged,
  usableStatus,
  type StoreFiles,
} from "./support/auditedStore";
import {
  approverSnapshot,
  nextMessage,
  request,
  type DaemonClient,
} from "./support/daemonClient";
import {
  connect,
  importSource,
  registeredWithApprover,
  startApprovingDaemon as start,
  type DevDaemon,
} from "./support/devDaemon";
import { noAccessMode } from "./support/fileModes";
import { requestMessage } from "./support/protocolSamples";
import { spawnVias, startSessionProcessTree } from "./support/sessionProcess";
import {
  ask,
  importRequest,
  restoreRequest,
  review,
  reviewProfileRequest,
  reviewRequest,
} from "./support/storeApprover";

// Reviewing, importing and restoring the profile store over the approver's
// socket: the real daemon process, store files and session engines. This
// process is the approver, and the adapter where one is needed; where a
// session needs a parent, real session processes are. Test doubles: none.

/** Each test resolves several policies in the daemon, about 1 s for the first. */
const storeTestTimeoutMs = 90_000;

const { defaultProfile } = builtinPolicyConfig({
  runtime: piRuntimeInputs({}),
});

type ProfileDeclaration = Partial<ProfileConfigProfile>;

/** A profile file; each profile is named, and extends the shipped default, unless it says. */
function profilesSource({
  profiles,
  selected = defaultProfile,
}: {
  readonly profiles: Readonly<Record<string, ProfileDeclaration>>;
  readonly selected?: string;
}): string {
  return JSON.stringify({
    defaultProfile: selected,
    profiles: Object.fromEntries(
      Object.entries(profiles).map(([name, profile]) => [
        name,
        { description: name, extends: [defaultProfile], ...profile },
      ]),
    ),
  });
}

const team = "team";
const teamSource = ({ description }: { readonly description: string }) =>
  profilesSource({ profiles: { [team]: { description } } });
const first = teamSource({ description: "First" });
const second = teamSource({ description: "Second" });
const third = teamSource({ description: "Third" });

/** An approver on `target` that has read its snapshot. */
async function approverOn({ target }: { readonly target: DevDaemon }) {
  const approver = await connect({ target, role: "approver" });
  await approverSnapshot({ approver });
  return approver;
}

/** Review and import `source`, expecting both to succeed. */
async function importAsApprover({
  approver,
  source,
}: {
  readonly approver: DaemonClient;
  readonly source: string;
}) {
  const reviewed = await review({
    approver,
    change: { kind: "import", source },
  });
  expect(
    await ask({ approver, message: importRequest({ review: reviewed }) }),
  ).toMatchObject({
    ok: true,
    result: { revision: reviewed.candidateRevision },
  });
  return reviewed;
}

/** A daemon and an approver, with each source imported in order. */
async function storeHolding({
  sources,
}: {
  readonly sources: readonly string[];
}) {
  const target = await start();
  const files = guardLayoutFor({ stateRoot: target.stateRoot });
  for (const source of sources)
    importSource({ stateRoot: target.stateRoot, source });
  return { target, files, approver: await approverOn({ target }) };
}

const read = ({ filePath }: { readonly filePath: string }) =>
  fs.readFileSync(filePath, "utf8");

const refusedWith = ({ code }: { readonly code: ProtocolErrorCode }) => ({
  type: "response",
  ok: false,
  error: { code },
});

describe("importing a reviewed source", { timeout: storeTestTimeoutMs }, () => {
  it("installs exactly the reviewed bytes on first run, records the attestation, and spends the review", async () => {
    const { target, files, approver } = await storeHolding({ sources: [] });

    const reviewed = await review({
      approver,
      change: { kind: "import", source: first },
    });
    expect(reviewed).toMatchObject({
      state: usableStatus({ source: undefined }),
      candidateRevision: profileSourceRevision({ source: first }),
      backupRevision: null,
      replaces: { kind: "none" },
      baseline: "current",
      profiles: [{ profile: team, change: "added" }],
    });
    // Reviewing changed nothing.
    expect(fs.existsSync(files.profilesFile)).toBe(false);

    const message = importRequest({ review: reviewed });
    expect(await ask({ approver, message })).toMatchObject({
      ok: true,
      result: { revision: reviewed.candidateRevision },
    });

    expect(read({ filePath: files.profilesFile })).toBe(first);
    expect(await approver.nextFrame()).toStrictEqual(
      storeChanged({ store: usableStatus({ source: first }) }),
    );
    const { records } = readAuditLog({ directory: files.auditDirectory });
    expect(
      records.filter(({ kind }) => kind === "store.imported"),
    ).toMatchObject([
      {
        revision: reviewed.candidateRevision,
        attestation: message.params.attestation.kind,
        replacedRevision: null,
      },
    ]);
    expect(await ask({ approver, message })).toMatchObject(
      refusedWith({ code: "unknown_review" }),
    );
    expect((await approverSnapshotOf({ target })).store).toStrictEqual(
      usableStatus({ source: first }),
    );
  });

  const failures: {
    readonly code: StoreFailureCode;
    readonly replaces: ReplacedSource["kind"];
    readonly sources: readonly string[];
    readonly fail: (files: StoreFiles) => void;
  }[] = [
    {
      code: "source_changed",
      replaces: "readable",
      sources: [first],
      fail: ({ profilesFile }) => fs.appendFileSync(profilesFile, "\n"),
    },
    {
      code: "source_missing",
      replaces: "none",
      sources: [first],
      fail: ({ profilesFile }) => fs.rmSync(profilesFile),
    },
    {
      code: "source_unreadable",
      replaces: "unreadable",
      sources: [first],
      fail: ({ profilesFile }) => fs.chmodSync(profilesFile, noAccessMode),
    },
    {
      code: "source_unmanaged",
      replaces: "readable",
      sources: [],
      fail: ({ profilesFile }) =>
        fs.writeFileSync(profilesFile, first, { mode: privateFileMode }),
    },
    {
      code: "manifest_invalid",
      replaces: "readable",
      sources: [first],
      fail: ({ storeManifest }) => fs.writeFileSync(storeManifest, "{"),
    },
    {
      code: "manifest_future_version",
      replaces: "readable",
      sources: [first],
      fail: ({ storeManifest }) =>
        fs.writeFileSync(
          storeManifest,
          JSON.stringify({ version: storeManifestVersion + 1, data: {} }),
        ),
    },
  ];
  it.each(failures)(
    "recovers a store that is $code, reviewing it against no baseline",
    async ({ code, replaces, sources, fail }) => {
      const { files, approver } = await storeHolding({ sources });
      fail(files);

      expect(
        await importAsApprover({ approver, source: second }),
      ).toMatchObject({
        state: { status: "failed", code },
        replaces: { kind: replaces },
        baseline: "none",
        defaultProfile: { before: null },
        profiles: [{ profile: team, change: "added" }],
      });

      expect(read({ filePath: files.profilesFile })).toBe(second);
      expect([await approver.nextFrame(), await approver.nextFrame()]).toEqual([
        storeChanged({ store: { status: "failed", code } }),
        storeChanged({ store: usableStatus({ source: second }) }),
      ]);
    },
  );
});

/** What a fresh approver connection is told. */
async function approverSnapshotOf({ target }: { readonly target: DevDaemon }) {
  const approver = await connect({ target, role: "approver" });
  return approverSnapshot({ approver });
}

describe("restoring the backup", { timeout: storeTestTimeoutMs }, () => {
  it("swaps the source and its backup, so a second restore undoes the first", async () => {
    const { files, approver } = await storeHolding({
      sources: [first, second],
    });

    for (const { restored, replaced } of [
      { restored: first, replaced: second },
      { restored: second, replaced: first },
    ]) {
      const reviewed = await review({ approver, change: { kind: "restore" } });
      expect(reviewed).toMatchObject({
        candidateRevision: profileSourceRevision({ source: restored }),
        backupRevision: profileSourceRevision({ source: restored }),
        profiles: [
          { profile: team, change: "changed", changedFields: ["description"] },
        ],
      });
      expect(
        await ask({ approver, message: restoreRequest({ review: reviewed }) }),
      ).toMatchObject({
        ok: true,
        result: { revision: reviewed.candidateRevision },
      });
      expect(read({ filePath: files.profilesFile })).toBe(restored);
      expect(read({ filePath: files.profilesBackup })).toBe(replaced);
    }
  });

  it("is not reviewable without a backup", async () => {
    const { approver } = await storeHolding({ sources: [first] });

    expect(
      await ask({
        approver,
        message: reviewRequest({ change: { kind: "restore" } }),
      }),
    ).toMatchObject(refusedWith({ code: "backup_unavailable" }));
  });
});

describe(
  "a commit that is not what was reviewed",
  {
    timeout: storeTestTimeoutMs,
  },
  () => {
    it("is refused as stale once another approver's import changed the store", async () => {
      const { target, files, approver } = await storeHolding({
        sources: [first],
      });
      const reviewed = await review({
        approver,
        change: { kind: "import", source: second },
      });
      await importAsApprover({
        approver: await approverOn({ target }),
        source: third,
      });

      expect(
        await ask({ approver, message: importRequest({ review: reviewed }) }),
      ).toMatchObject(refusedWith({ code: "stale_review" }));
      expect(read({ filePath: files.profilesFile })).toBe(third);
    });

    it("is refused as stale after a second outside edit with the same failure code", async () => {
      const { files, approver } = await storeHolding({ sources: [first] });
      fs.writeFileSync(files.profilesFile, `${first}\n`);
      const reviewed = await review({
        approver,
        change: { kind: "import", source: second },
      });
      const later = `${first}\n\n`;
      fs.writeFileSync(files.profilesFile, later);

      expect(
        await ask({ approver, message: importRequest({ review: reviewed }) }),
      ).toMatchObject(refusedWith({ code: "stale_review" }));
      expect(read({ filePath: files.profilesFile })).toBe(later);
    });

    it("is refused as stale once the backup changed", async () => {
      const { files, approver } = await storeHolding({
        sources: [first, second],
      });
      const reviewed = await review({ approver, change: { kind: "restore" } });
      fs.writeFileSync(files.profilesBackup, third);

      expect(
        await ask({ approver, message: restoreRequest({ review: reviewed }) }),
      ).toMatchObject(refusedWith({ code: "stale_review" }));
      // Naming the backup now there does not help: it was not reviewed.
      expect(
        await ask({
          approver,
          message: restoreRequest({
            review: {
              ...reviewed,
              backupRevision: profileSourceRevision({ source: third }),
            },
          }),
        }),
      ).toMatchObject(refusedWith({ code: "stale_review" }));
      expect(read({ filePath: files.profilesFile })).toBe(second);
    });

    it("is refused as stale when it names another state, and the review can still be committed", async () => {
      const { approver } = await storeHolding({ sources: [first] });
      const reviewed = await review({
        approver,
        change: { kind: "import", source: second },
      });

      expect(
        await ask({
          approver,
          message: importRequest({
            review: { ...reviewed, state: usableStatus({ source: third }) },
          }),
        }),
      ).toMatchObject(refusedWith({ code: "stale_review" }));
      expect(
        await ask({ approver, message: importRequest({ review: reviewed }) }),
      ).toMatchObject({ ok: true });
    });

    it("is refused for a review of another connection, of the other kind, or since replaced", async () => {
      const { target, files, approver } = await storeHolding({
        sources: [first, second],
      });
      const reviewed = await review({
        approver,
        change: { kind: "import", source: third },
      });
      const unknown = refusedWith({ code: "unknown_review" });
      const message = importRequest({ review: reviewed });

      const other = await approverOn({ target });
      expect(await ask({ approver: other, message })).toMatchObject(unknown);
      expect(
        await ask({ approver, message: restoreRequest({ review: reviewed }) }),
      ).toMatchObject(unknown);
      // Even a review that is refused replaces the last.
      expect(
        await ask({
          approver,
          message: reviewRequest({ change: { kind: "import", source: "{" } }),
        }),
      ).toMatchObject(refusedWith({ code: "source_refused" }));
      expect(await ask({ approver, message })).toMatchObject(unknown);
      expect(read({ filePath: files.profilesFile })).toBe(second);
    });

    it.each([
      "store.review",
      "store.reviewProfile",
      "store.import",
      "store.restore",
    ] as const)("is refused to an adapter: %s", async (method) => {
      const target = await start();
      const adapter = await connect({ target, role: "adapter" });

      adapter.send({ message: requestMessage({ method, requestId: 1 }) });

      expect(await adapter.nextFrame()).toMatchObject({
        type: "error",
        error: { code: "role_not_allowed" satisfies ProtocolErrorCode },
      });
    });
  },
);

describe(
  "a source that cannot be installed",
  {
    timeout: storeTestTimeoutMs,
  },
  () => {
    it.each([
      {
        label: "does not parse",
        source: "{",
        // jsonc-parser's own name for it.
        naming: "CloseBraceExpected",
      },
      {
        label: "nests deeper than the parser can follow",
        source: "[".repeat(100_000),
        naming: "nested",
      },
      {
        label: "extends a profile that does not exist",
        source: profilesSource({ profiles: { [team]: { extends: ["gone"] } } }),
        naming: "gone",
      },
      // Without the lone surrogate this is a valid source.
      {
        label: "is not well-formed Unicode",
        source: `${first}// \uD800`,
        naming: new GuardStoreSourceNotWellFormedError().message,
      },
    ])("is refused at review when it $label", async ({ source, naming }) => {
      const { approver } = await storeHolding({ sources: [] });
      const message: unknown = expect.stringContaining(naming);

      expect(
        await ask({
          approver,
          message: reviewRequest({ change: { kind: "import", source } }),
        }),
      ).toMatchObject({
        ok: false,
        error: { code: "source_refused" satisfies ProtocolErrorCode, message },
      });
    });

    it("is refused in a short answer when its error quotes a very long name", async () => {
      const { approver } = await storeHolding({ sources: [] });

      const answer = await ask({
        approver,
        message: reviewRequest({
          change: {
            kind: "import",
            source: profilesSource({
              profiles: {
                [team]: { extends: ["x".repeat(maxStoreErrorTextLength)] },
              },
            }),
          },
        }),
      });

      expect(answer).toMatchObject(refusedWith({ code: "source_refused" }));
      if (answer.type !== "response" || answer.ok)
        throw new Error("The source was not refused");
      expect(answer.error.message).toHaveLength(
        maxStoreErrorTextLength + "...".length,
      );
    });
  },
);

describe(
  "a source that resolves to more policy than Guard holds",
  { timeout: storeTestTimeoutMs },
  () => {
    const {
      profileEntries,
      profileProtectedRules,
      resolvedEntries,
      mergedEntries,
      directoryGlobCharacters,
    } = profileResolutionLimits;
    const rule = { pattern: "*", decision: "deny" } as const;
    const own = {
      tools: { bash: [rule] },
      readPaths: [rule],
      writePaths: [rule],
    };
    const inherited = `${policyReferencePrefix({ kind: "customRuleset" })}rules`;
    /** `count` profiles; each is `profileAt` its index. */
    const profilesOf = ({
      count,
      profileAt,
    }: {
      readonly count: number;
      readonly profileAt: (index: number) => object;
    }) =>
      Object.fromEntries(
        Array.from({ length: count }, (_unused, index) => [
          `p${index}`,
          { description: `p${index}`, ...profileAt(index) },
        ]),
      );
    const rulesets = ({ rules }: { readonly rules: number }) => ({
      rules: {
        ...own,
        tools: { bash: Array.from({ length: rules }, () => rule) },
      },
    });

    it.each([
      {
        label: "a chain that doubles its rules at each of 30 levels",
        source: {
          profiles: profilesOf({
            count: 30,
            profileAt: (index) =>
              index === 0
                ? own
                : { extends: [`p${index - 1}`, `p${index - 1}`] },
          }),
        },
        limit: profileEntries,
      },
      {
        label: "more protected paths than are compared in pairs",
        source: {
          profiles: profilesOf({
            count: 1,
            profileAt: () => ({
              ...own,
              protectedPathRules: Array.from(
                { length: profileProtectedRules + 1 },
                () => rule,
              ),
            }),
          }),
        },
        limit: profileProtectedRules,
      },
      {
        label: "many profiles that each inherit one large rule set",
        source: {
          rulesets: rulesets({ rules: 1_000 }),
          profiles: profilesOf({
            count: Math.ceil(resolvedEntries / 1_000),
            profileAt: () => ({ extends: [inherited] }),
          }),
        },
        limit: resolvedEntries,
      },
      {
        label: "small profiles that take very many merges to resolve",
        source: {
          rulesets: { ...rulesets({ rules: 1_000 }), none: { tools: {} } },
          profiles: profilesOf({
            count: 1,
            profileAt: () => ({
              extends: [
                inherited,
                ...Array.from(
                  { length: Math.ceil(mergedEntries / 1_000) },
                  () =>
                    `${policyReferencePrefix({ kind: "customRuleset" })}none`,
                ),
              ],
            }),
          }),
        },
        limit: mergedEntries,
      },
      {
        label: "many directory globs that are slow to match",
        source: {
          profiles: profilesOf({
            count: Math.ceil(directoryGlobCharacters / 1_000) + 1,
            profileAt: () => ({
              ...own,
              directoryGlobs: [`/**/${"a".repeat(1_000)}`],
            }),
          }),
        },
        limit: directoryGlobCharacters,
      },
    ])(
      "is refused at review, naming the limit, and the connection goes on: $label",
      async ({ source, limit }) => {
        const { approver } = await storeHolding({ sources: [first] });
        const message: unknown = expect.stringContaining(String(limit));

        expect(
          await ask({
            approver,
            message: reviewRequest({
              change: { kind: "import", source: JSON.stringify(source) },
            }),
          }),
        ).toMatchObject({
          ok: false,
          error: {
            code: "source_refused" satisfies ProtocolErrorCode,
            message,
          },
        });
        await importAsApprover({ approver, source: second });
      },
    );
  },
);

/** `parts` as one JSON object; unlike JSON.stringify, a key can repeat. */
const jsonObject = (
  ...parts: readonly (readonly [key: string, valueJson: string])[]
) =>
  `{${parts.map(([key, valueJson]) => `${JSON.stringify(key)}:${valueJson}`).join(",")}}`;

describe("a source that repeats a key", { timeout: storeTestTimeoutMs }, () => {
  const declaration = ({ sandbox }: { readonly sandbox: boolean }) =>
    JSON.stringify({
      description: team,
      extends: [defaultProfile],
      ...(sandbox ? {} : { sandbox }),
    });
  const sandboxed = declaration({ sandbox: true });
  const unsandboxed = declaration({ sandbox: false });

  it.each([
    {
      label: "profiles, the first without the profile the last installs",
      source: jsonObject(
        ["profiles", "{}"],
        ["profiles", jsonObject([team, unsandboxed])],
      ),
      repeated: "/profiles",
    },
    {
      label: "profiles, the first naming a profile the last lacks",
      source: jsonObject(
        ["profiles", jsonObject([team, sandboxed])],
        ["profiles", "{}"],
      ),
      repeated: "/profiles",
    },
    {
      label: "a profile's name",
      source: jsonObject([
        "profiles",
        jsonObject([team, sandboxed], [team, unsandboxed]),
      ]),
      repeated: `/profiles/${team}`,
    },
    {
      label: "a key inside a profile",
      source: jsonObject([
        "profiles",
        jsonObject([
          team,
          jsonObject(
            ["description", JSON.stringify(team)],
            ["extends", JSON.stringify([defaultProfile])],
            ["sandbox", "{}"],
            ["sandbox", "false"],
          ),
        ]),
      ]),
      repeated: `/profiles/${team}/sandbox`,
    },
  ])(
    "is refused at review, naming the key, and the connection goes on: $label",
    async ({ source, repeated }) => {
      const { approver } = await storeHolding({ sources: [first] });
      const message: unknown = expect.stringContaining(`'${repeated}'`);

      expect(
        await ask({
          approver,
          message: reviewRequest({ change: { kind: "import", source } }),
        }),
      ).toMatchObject({
        ok: false,
        error: { code: "source_refused" satisfies ProtocolErrorCode, message },
      });
      await importAsApprover({ approver, source: second });
    },
  );
});

describe("what a review shows", { timeout: storeTestTimeoutMs }, () => {
  const base = "base";
  const allow = { pattern: "probe-a *", decision: "allow" } as const;
  const deny = { pattern: "probe-b *", decision: "deny" } as const;
  const outside = {
    pattern: "probe-c",
    cwd: "/work/probe",
    decision: "allow",
    sandbox: "off",
  } as const;

  it("shows the default profile, directory globs, prompt paths, and changes that come only through extends", async () => {
    const globs = ["~/work/**"];
    const declaredPath = "~/team.md";
    const { approver } = await storeHolding({
      sources: [
        profilesSource({
          profiles: {
            [base]: { tools: { bash: [allow, deny] } },
            [team]: { extends: [base] },
          },
        }),
      ],
    });

    const reviewed = await review({
      approver,
      change: {
        kind: "import",
        source: profilesSource({
          selected: team,
          profiles: {
            [base]: { tools: { bash: [allow, deny, outside] } },
            [team]: {
              extends: [base],
            },
            guided: { directoryGlobs: globs, promptFile: declaredPath },
          },
        }),
      },
    });

    expect(reviewed).toMatchObject({
      baseline: "current",
      defaultProfile: { before: defaultProfile, after: team },
      directoryGlobs: {
        before: [],
        after: [{ profile: "guided", directoryGlobs: globs }],
      },
      promptFiles: [{ profile: "guided", declaredPath }],
    });
    const added = {
      change: "changed",
      addedRules: 1,
      removedRules: 0,
      unsandboxedRules: { added: 1, removed: 0 },
      sandboxed: { before: true, after: true },
    };
    expect(
      reviewed.profiles.filter(({ profile }) => profile !== "guided"),
    ).toMatchObject([
      { profile: base, inheritedOnly: false, ...added },
      { profile: team, inheritedOnly: true, ...added },
    ]);
    expect(
      await ask({
        approver,
        message: reviewProfileRequest({
          reviewId: reviewed.reviewId,
          profile: team,
        }),
      }),
    ).toMatchObject({
      ok: true,
      result: {
        profile: team,
        inheritedOnly: true,
        rules: [
          { section: "tools.bash", added: [{ rule: outside }], removed: [] },
        ],
      },
    });
    // A profile the review does not list has nothing to show.
    expect(
      await ask({
        approver,
        message: reviewProfileRequest({
          reviewId: reviewed.reviewId,
          profile: defaultProfile,
        }),
      }),
    ).toMatchObject(refusedWith({ code: "unknown_review" }));
  });

  it("tells a rule added before one it ties with from the same rule added after it", async () => {
    const kept = { pattern: "deploy *", decision: "deny" } as const;
    const added = { pattern: "deploy *", decision: "allow" } as const;
    type BashRules = NonNullable<ProfileDeclaration["tools"]>["bash"];
    const holding = ({ bash }: { readonly bash: BashRules }) =>
      profilesSource({ profiles: { [team]: { tools: { bash } } } });
    const { approver } = await storeHolding({
      sources: [holding({ bash: [kept] })],
    });
    const addedIndex = async ({ bash }: { readonly bash: BashRules }) => {
      const { reviewId } = await review({
        approver,
        change: { kind: "import", source: holding({ bash }) },
      });
      const answer = await ask({
        approver,
        message: reviewProfileRequest({ reviewId, profile: team }),
      });
      const { rules } = parseOrThrow({
        unverifiedData:
          answer.type === "response" && answer.ok ? answer.result : answer,
        schema: protocolMethods["store.reviewProfile"].result,
        message: "a store.reviewProfile result",
      });
      expect(rules).toMatchObject([
        { added: [{ rule: added }], removed: [], reordered: false },
      ]);
      return JSON.stringify(rules);
    };

    // The later of two that tie decides, so these two deny and allow.
    expect(await addedIndex({ bash: [added, kept] })).not.toBe(
      await addedIndex({ bash: [kept, added] }),
    );
  });

  it("shows a change that only reorders rules, and one that removes a profile", async () => {
    const { approver } = await storeHolding({
      sources: [
        profilesSource({
          profiles: { [base]: { tools: { bash: [allow, deny] } }, [team]: {} },
        }),
      ],
    });

    const { profiles } = await review({
      approver,
      change: {
        kind: "import",
        source: profilesSource({
          profiles: { [base]: { tools: { bash: [deny, allow] } } },
        }),
      },
    });

    expect(profiles).toMatchObject([
      {
        profile: base,
        change: "changed",
        addedRules: 0,
        removedRules: 0,
        reorderedSections: 1,
      },
      { profile: team, change: "removed", sandboxed: { after: null } },
    ]);
  });

  it("refuses an answer over its byte budget, and the connection goes on", async () => {
    const { approver } = await storeHolding({ sources: [] });
    // Prompt paths are in the review itself, each here as long as is free.
    const promptFile = `/${"d".repeat(charactersPerEntry - 1)}`;
    const wide = profilesSource({
      profiles: Object.fromEntries(
        Array.from(
          { length: Math.ceil(reviewResponseBytes / promptFile.length) },
          (_unused, index) => [
            `wide-${index}`,
            {
              extends: undefined,
              promptFile,
              tools: { bash: [deny] },
              readPaths: [deny],
              writePaths: [deny],
            },
          ],
        ),
      ),
    });
    expect(
      await ask({
        approver,
        message: reviewRequest({ change: { kind: "import", source: wide } }),
      }),
    ).toMatchObject(refusedWith({ code: "review_too_large" }));

    // One profile's rules alone are over it, though the summary is not: what
    // cannot be shown must not be committable.
    const patternLength = 2000;
    const deep = profilesSource({
      profiles: {
        [team]: {
          tools: {
            bash: Array.from(
              { length: Math.ceil(reviewResponseBytes / patternLength) },
              (_unused, index) => ({
                pattern: String(index).padStart(patternLength, "d"),
                decision: "deny",
              }),
            ),
          },
        },
      },
    });
    expect(
      await ask({
        approver,
        message: reviewRequest({ change: { kind: "import", source: deep } }),
      }),
    ).toMatchObject(refusedWith({ code: "review_too_large" }));
    await importAsApprover({ approver, source: first });
  });
});

describe("live sessions", { timeout: storeTestTimeoutMs }, () => {
  /** A tool no rule names: the engine decides it as an ASK. */
  const askedOperation = {
    kind: "customTool",
    toolName: "unruled_tool",
    input: { value: 1 },
  } as const satisfies Operation;
  const shellOperation = {
    kind: "shell",
    command: "ls -la",
  } as const satisfies Operation;

  function callRequest({
    callId,
    operation,
  }: {
    readonly callId: string;
    readonly operation: Operation;
  }) {
    return {
      ...requestMessage({ method: "call.request", requestId: 1 }),
      params: { callId, operation, owner: "guard" as const },
    };
  }

  it("end up as the review said: a root under its new profile, and a child whose profile is gone blocked", async () => {
    const parent = "parent";
    const target = await start();
    const { stateRoot } = target;
    const project = path.join(stateRoot, "project");
    fs.mkdirSync(project);
    const selecting = ({ profile }: { readonly profile: string }) =>
      profilesSource({
        profiles: { [profile]: { directoryGlobs: [project] } },
      });
    importSource({ stateRoot, source: selecting({ profile: parent }) });
    const approver = await approverOn({ target });
    const tree = startSessionProcessTree({ socketPath: target.requestSocket });
    onTestFinished(() => tree.dispose());
    await tree.register({ path: [], startupCwd: project });
    const child = [await tree.spawnChild({ path: [], via: spawnVias.direct })];
    await tree.register({ path: child, startupCwd: project });
    const registered = [];
    for (let count = 0; count < 2; count++) {
      const added = await nextMessage({ client: approver, role: "approver" });
      if (added.type !== "event" || added.event !== "session.added")
        throw new Error(`Not session.added: ${JSON.stringify(added)}`);
      registered.push(added.data.session);
    }
    const [rootSession, childSession] = registered;

    const { sessions } = await importAsApprover({
      approver,
      source: selecting({ profile: team }),
    });

    expect(sessions).toStrictEqual([
      { sessionId: rootSession?.sessionId, before: parent, after: team },
      { sessionId: childSession?.sessionId, before: parent, after: null },
    ]);
    const message = callRequest({ callId: "c1", operation: shellOperation });
    expect(await tree.request({ path: [], message })).toMatchObject({
      ok: true,
      result: { decision: "allow" },
    });
    const namingTeam: unknown = expect.stringContaining(team);
    expect(
      await tree.request({
        path: [],
        message: requestMessage({ method: "session.status", requestId: 2 }),
      }),
    ).toMatchObject({ ok: true, result: { statusLine: namingTeam } });
    const namingGoneProfile: unknown = expect.stringContaining(
      missingProfileMessage({ profile: parent }),
    );
    expect(await tree.request({ path: child, message })).toMatchObject({
      ok: true,
      result: { decision: "deny", message: namingGoneProfile },
    });
  });

  it("cannot begin a call allowed before the import, nor have a pending one allowed after it", async () => {
    const target = await start();
    const { approver, adapter, sessionId } = await registeredWithApprover({
      target,
    });
    const send = (message: Parameters<typeof request>[0]["message"]) =>
      request({ client: adapter, role: "adapter", message });
    expect(
      await send(callRequest({ callId: "c1", operation: shellOperation })),
    ).toMatchObject({ ok: true, result: { decision: "allow" } });
    expect(
      await send(callRequest({ callId: "c2", operation: askedOperation })),
    ).toMatchObject({ ok: true, result: { state: "pending" } });
    const added = await nextMessage({ client: approver, role: "approver" });
    if (added.type !== "event" || added.event !== "ask.added")
      throw new Error(`Not ask.added: ${JSON.stringify(added)}`);
    const { askId, viewRevision } = added.data.ask;

    const reviewed = await importAsApprover({ approver, source: first });

    expect(reviewed).toMatchObject({
      pendingAsks: 1,
      sessions: [{ sessionId, before: defaultProfile, after: defaultProfile }],
    });
    const begin = requestMessage({ method: "call.begin", requestId: 2 });
    expect(
      await send({
        ...begin,
        params: { callId: "c1", operation: shellOperation },
      }),
    ).toMatchObject(refusedWith({ code: "stale_revision" }));
    const decide = requestMessage({ method: "ask.decide", requestId: 3 });
    expect(
      await request({
        client: approver,
        role: "approver",
        message: {
          ...decide,
          params: {
            ...decide.params,
            askId,
            viewRevision,
            choice: { kind: "allowOnce" },
          },
        },
      }),
    ).toMatchObject({ ok: true });
    for (;;) {
      const event = await nextMessage({ client: adapter, role: "adapter" });
      if (event.type === "event" && event.event === "session.changed") continue;
      expect(event).toMatchObject({
        event: "call.resolved",
        data: { callId: "c2", askId, decision: "deny" },
      });
      break;
    }
  });
});
