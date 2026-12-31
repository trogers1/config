import { describe, expect, it } from "vitest";
import { type ProfileAuthoringDraft } from "../modules/core.lib";
import { loadProfileConfigSource } from "../modules/profileConfig";
import { piRuntimeInputs } from "../modules/piRuntimeInputs";
import {
  policyReferencePrefix,
  type ProfileConfigProfile,
} from "../modules/policyHelpers";
import { profileResolutionLimits } from "../modules/profileResolutionLimits";
import { builtinPolicyConfig } from "../modules/profiles.lib";
import { type DaemonClient } from "./support/daemonClient";
import { approverOn, teamProfile as team } from "./support/devDaemon";
import {
  draftChange,
  draftTestTimeoutMs,
  open,
  storeHolding,
} from "./support/profileDrafts";
import {
  ask,
  commitRequest,
  openDraftRequest,
  refusedWith,
  review,
  reviewRequest,
} from "./support/storeApprover";

// What an edit of one part of a profile does to the source in the store: the
// real daemon process and store files. This process is the approver. Test
// doubles: none.

const runtimeInputs = piRuntimeInputs({});
const { defaultProfile } = builtinPolicyConfig({ runtime: runtimeInputs });
const parent = "parent";
const parentWritePath = "/parent/writes";

type Definition = ProfileAuthoringDraft["definition"];

/** Open `team`, change its definition, and review and commit the result. */
async function edit({
  approver,
  change,
}: {
  readonly approver: DaemonClient;
  readonly change: (definition: Definition) => Definition;
}): Promise<void> {
  const { draft } = await open({ approver, mode: "edit", profile: team });
  const reviewed = await review({
    approver,
    change: draftChange({
      draft: { ...draft, definition: change(draft.definition) },
    }),
  });
  expect(
    await ask({ approver, message: commitRequest({ review: reviewed }) }),
  ).toMatchObject({ ok: true });
}

/** What the store's source declares for `team` now. */
async function declared({
  approver,
}: {
  readonly approver: DaemonClient;
}): Promise<Definition> {
  return (await open({ approver, mode: "edit", profile: team })).draft
    .definition;
}

/** The sandbox text of each parent; the default profile's is on. */
const parents = {
  sandboxed: `{ "network": "deny", "extraWritePaths": ["${parentWritePath}"] }`,
  unsandboxed: "false",
} as const;

/** `team`, with `sandbox` as its text, over a parent of the given kind. */
const sandboxSource = ({
  over,
  sandbox,
}: {
  readonly over: keyof typeof parents;
  readonly sandbox: string | undefined;
}) => `{
  "defaultProfile": "${team}",
  "profiles": {
    "${parent}": {
      "description": "Parent",
      "extends": ["${defaultProfile}"],
      "sandbox": ${parents[over]},
    },
    "${team}": {
      "description": "Team",
      "extends": ["${parent}"],
      ${sandbox === undefined ? "" : `"sandbox": ${sandbox},`}
    },
  },
}
`;

/** The policy sandbox `team` resolves to in a source. */
const resolvedSandbox = ({ source }: { readonly source: string }) =>
  loadProfileConfigSource({
    runtimeInputs,
    configPath: "profiles.jsonc",
    source,
    lintConflicts: false,
  }).profiles[team]?.policy.sandbox;

describe("editing a sandbox", { timeout: draftTestTimeoutMs }, () => {
  const installs: {
    readonly label: string;
    readonly over: keyof typeof parents;
    readonly stored: string | undefined;
    readonly edited: ProfileConfigProfile["sandbox"];
    /** What `team` resolves to; `parent` for the parent's own. */
    readonly expected: "parent" | { readonly network: "allow" | "deny" };
  }[] = [
    {
      label: "false, over a sandboxed parent, to settings",
      over: "sandboxed",
      stored: "false",
      edited: { network: "deny" },
      expected: { network: "deny" },
    },
    {
      label: "false, over an unsandboxed parent, to settings",
      over: "unsandboxed",
      stored: "false",
      edited: { network: "deny" },
      expected: { network: "deny" },
    },
    {
      label: "false to no settings of its own",
      over: "sandboxed",
      stored: "false",
      edited: {},
      expected: "parent",
    },
    {
      label: "its only setting, before a trailing comma, to none",
      over: "sandboxed",
      stored: '{ "network": "allow", }',
      edited: {},
      expected: "parent",
    },
    {
      label: "its first setting, before a trailing comma, to another",
      over: "sandboxed",
      stored: '{ "network": "allow", }',
      edited: { allowLocalBinding: true },
      expected: { network: "deny" },
    },
  ];
  it.each(installs)(
    "installs a change of $label",
    async ({ over, stored, edited, expected }) => {
      const source = sandboxSource({ over, sandbox: stored });
      const { approver, installed } = await storeHolding({ source });
      const { draft } = await open({ approver, mode: "edit", profile: team });

      const reviewed = await review({
        approver,
        change: draftChange({
          draft: {
            ...draft,
            definition: { ...draft.definition, sandbox: edited },
          },
        }),
      });

      expect(reviewed.profiles).toMatchObject([
        { profile: team, sandboxed: { after: true } },
      ]);
      expect(
        await ask({ approver, message: commitRequest({ review: reviewed }) }),
      ).toMatchObject({ ok: true });
      const after = resolvedSandbox({ source: installed() });
      if (expected === "parent")
        expect(after).toEqual(
          resolvedSandbox({
            source: sandboxSource({ over, sandbox: undefined }),
          }),
        );
      else expect(after).toMatchObject(expected);
    },
  );

  it.each([
    { label: "false", stored: "false" },
    { label: "absent", stored: undefined },
  ])(
    "refuses no settings over an unsandboxed parent when it was $label",
    async ({ stored }) => {
      const source = sandboxSource({ over: "unsandboxed", sandbox: stored });
      const { approver, installed } = await storeHolding({ source });
      const { draft } = await open({ approver, mode: "edit", profile: team });
      const message: unknown = expect.stringMatching(/^sandbox: /u);

      expect(
        await ask({
          approver,
          message: reviewRequest({
            change: draftChange({
              draft: {
                ...draft,
                definition: { ...draft.definition, sandbox: {} },
              },
            }),
          }),
        }),
      ).toMatchObject({ ok: false, error: { code: "draft_refused", message } });

      expect(installed()).toBe(source);
      // The connection is still served.
      expect(
        await ask({
          approver,
          message: openDraftRequest({ mode: "edit", profile: team }),
        }),
      ).toMatchObject({ ok: true });
    },
  );

  it.each([
    { label: "absent", stored: undefined },
    {
      label: "one that overwrites a path list it does not name",
      stored: '{ "overwritePathArrays": ["extraWritePaths"] }',
    },
  ])(
    "keeps $label as it resolves when only the emoji changes",
    async ({ stored }) => {
      const source = sandboxSource({ over: "sandboxed", sandbox: stored });
      const { approver, installed } = await storeHolding({ source });
      const { draft } = await open({ approver, mode: "edit", profile: team });

      const reviewed = await review({
        approver,
        change: draftChange({
          draft: {
            ...draft,
            definition: { ...draft.definition, emoji: "🛠️" },
          },
        }),
      });

      // An emoji changes nothing a policy decides, so no profile is listed.
      expect(reviewed.profiles).toEqual([]);
      expect(
        await ask({ approver, message: commitRequest({ review: reviewed }) }),
      ).toMatchObject({ ok: true });
      expect(resolvedSandbox({ source: installed() })).toEqual(
        resolvedSandbox({ source }),
      );
    },
  );
});

const deny = (name: string) =>
  ({ pattern: `${name} *`, decision: "deny" }) as const;
const rule = (name: string) => JSON.stringify(deny(name));
const kept = "/* kept */";

/** `team`, whose Bash rules are the text `bash`. */
const bashSource = ({ bash }: { readonly bash: string }) => `{
  "defaultProfile": "${team}",
  "profiles": {
    "${team}": {
      "description": "Team",
      "extends": ["${defaultProfile}"],
      "tools": { "bash": ${bash} },
    },
  },
}
`;

/** `team` with nothing inherited, so that its own entries may fill it. */
const standaloneTeam = ({ tools }: Pick<Definition, "tools">) =>
  ({
    description: "Team",
    tools,
    readPaths: [{ pattern: "~/reads", decision: "allow" }],
    writePaths: [{ pattern: "~/writes", decision: "allow" }],
    protectedPathRules: [],
  }) satisfies Definition;
/** Entries left to a standalone profile, with room for its own paths. */
const sparseEntries = profileResolutionLimits.profileEntries - 100;

describe("editing a list", { timeout: draftTestTimeoutMs }, () => {
  it.each([
    {
      label: "changes the last rule twice",
      stored: `[\n${rule("a")},\n${rule("b")},\n]`,
      edits: [
        ["a", "c"],
        ["a", "d"],
      ],
    },
    {
      label: "removes the only rule",
      stored: `[${rule("a")}]`,
      edits: [[]],
    },
    {
      label: "removes the only rule, before a trailing comma",
      stored: `[${rule("a")},]`,
      edits: [[]],
    },
    {
      label: "replaces two adjacent rules",
      stored: `[${rule("a")}, ${rule("b")}, ${rule("c")}]`,
      edits: [["d", "e", "c"]],
    },
    {
      label: "appends two rules",
      stored: `[${rule("a")}]`,
      edits: [["a", "b", "c"]],
    },
    {
      label: "appends two rules after a trailing comma",
      stored: `[${rule("a")},]`,
      edits: [["a", "b", "c"]],
    },
    {
      label: "empties the list, and fills it again",
      stored: `[${rule("a")}, ${rule("b")},]`,
      edits: [[], ["c", "d"]],
    },
    {
      label: "removes a middle rule whose comma follows a comment",
      stored: `[${rule("a")} ${kept}, ${rule("b")}]`,
      edits: [["b"]],
    },
    {
      label: "removes the last rule, whose comma follows a comment",
      stored: `[${rule("a")}, ${rule("b")} ${kept},]`,
      edits: [["a"]],
    },
    {
      label: "replaces the last rule, whose comma follows a comment",
      stored: `[${rule("a")}, ${rule("b")} ${kept},]`,
      edits: [["a", "c"]],
    },
    {
      label: "moves a rule to the front",
      stored: `[${rule("a")}, ${rule("b")} ${kept}, ${rule("c")}]`,
      edits: [["c", "a", "b"]],
    },
  ])("$label", async ({ stored, edits }) => {
    const source = bashSource({ bash: stored });
    const { approver, installed } = await storeHolding({ source });

    for (const names of edits) {
      const bash = names.map(deny);
      await edit({
        approver,
        change: (definition) => ({
          ...definition,
          tools: { ...definition.tools, bash },
        }),
      });
      expect((await declared({ approver })).tools?.bash).toEqual(bash);
    }

    expect(installed().includes(kept)).toBe(source.includes(kept));
  });

  it("changes every list of a profile at once", async () => {
    const source = `{
  "profiles": {
    "parent": { "description": "Parent", "extends": ["${defaultProfile}"] },
    "${team}": {
      "description": "Team",
      "extends": ["${defaultProfile}" ${kept},],
      "transforms": ["transform:deny-asks",],
      "directoryGlobs": ["~/a", "~/b",],
      "tools": {
        "first": [{ "decision": "deny" },],
        "bash": [${rule("a")},],
        "same": [{ "decision": "ask" } ${kept}],
      },
      "readPaths": [{ "pattern": "~/r", "decision": "deny" },],
      "writePaths": [{ "pattern": "~/w", "decision": "deny" },],
    },
  },
}
`;
    const { approver, installed } = await storeHolding({ source });
    const opened = await declared({ approver });
    const lists = {
      extends: ["parent", defaultProfile],
      transforms: [],
      directoryGlobs: ["~/b", "~/c"],
      tools: {
        ...opened.tools,
        first: [],
        bash: [deny("b"), deny("a")],
        second: [{ decision: "deny" }],
        third: [],
      },
      readPaths: [{ pattern: "~/r2", decision: "deny" }],
      writePaths: undefined,
      protectedPathRules: [{ pattern: "~/p", decision: "deny" }],
    } satisfies Partial<Definition>;

    await edit({
      approver,
      change: (definition) => ({ ...definition, ...lists }),
    });

    const after = await declared({ approver });
    expect(after).toEqual({ description: opened.description, ...lists });
    expect(installed().split(kept)).toHaveLength(source.split(kept).length);
  });

  it("changes lists in the edit that renames the profile", async () => {
    const renamed = "a much longer name than before";
    const child = "child";
    const { approver, installed } = await storeHolding({
      source: `{
  "defaultProfile": "${team}",
  "profiles": {
    "${child}": { "description": "Child", "extends": ["${team}",] },
    "parent": { "description": "Parent", "extends": ["${defaultProfile}"] },
    "${team}": {
      "description": "Team",
      "extends": ["${defaultProfile}",],
      "tools": { "bash": [${rule("a")} ${kept}, ${rule("b")},] },
    },
  },
}
`,
    });
    const { draft } = await open({ approver, mode: "edit", profile: team });
    const definition = {
      ...draft.definition,
      extends: ["parent", defaultProfile],
      tools: { bash: [deny("a"), deny("c")] },
    };

    const reviewed = await review({
      approver,
      change: draftChange({ draft: { ...draft, name: renamed, definition } }),
    });
    expect(
      await ask({ approver, message: commitRequest({ review: reviewed }) }),
    ).toMatchObject({ ok: true });

    const after = await open({ approver, mode: "edit", profile: renamed });
    expect(after.draft.definition).toEqual(definition);
    const childAfter = await open({ approver, mode: "edit", profile: child });
    expect(childAfter.draft.definition.extends).toEqual([renamed]);
    expect(installed()).toContain(kept);
  });

  it("refuses a stored profile over the entry limit, opened or drafted", async () => {
    const empty = "empty";
    const { approver, installed } = await storeHolding({
      source: JSON.stringify({
        rulesets: { [empty]: { tools: {} } },
        profiles: {
          [team]: {
            description: "Team",
            extends: [
              ...Array.from(
                { length: profileResolutionLimits.profileEntries },
                () =>
                  `${policyReferencePrefix({ kind: "customRuleset" })}${empty}`,
              ),
              defaultProfile,
            ],
          },
        },
      }),
    });
    const before = installed();
    const message: unknown = expect.stringMatching(/import a source/iu);
    const refused = {
      ok: false,
      error: { code: "profile_not_editable", message },
    };

    expect(
      await ask({
        approver,
        message: openDraftRequest({ mode: "edit", profile: team }),
      }),
    ).toMatchObject(refused);
    expect(
      await ask({
        approver,
        message: reviewRequest({
          change: draftChange({
            draft: {
              mode: "edit",
              originalName: team,
              name: team,
              definition: { description: "Less", extends: [defaultProfile] },
            },
          }),
        }),
      }),
    ).toMatchObject(refused);
    expect(installed()).toBe(before);
  });

  const denials = ({
    prefix,
    count,
  }: {
    readonly prefix: string;
    readonly count: number;
  }) =>
    Array.from({ length: count }, (_unused, index) =>
      deny(`${prefix}${index}`),
    );
  const largeSource = ({ tools }: Pick<Definition, "tools">) =>
    JSON.stringify(
      { profiles: { [team]: standaloneTeam({ tools }) } },
      undefined,
      2,
    );

  it("refuses a replacement of every rule too large to show, still answering another client", async () => {
    const source = largeSource({
      tools: { bash: denials({ prefix: "old", count: sparseEntries }) },
    });
    const { target, approver, installed } = await storeHolding({ source });
    const other = await approverOn({ target });
    const { draft } = await open({ approver, mode: "edit", profile: team });
    const bash = denials({ prefix: "new", count: sparseEntries });

    const [refused, answer] = await Promise.all([
      ask({
        approver,
        message: reviewRequest({
          change: draftChange({
            draft: {
              ...draft,
              definition: { ...draft.definition, tools: { bash } },
            },
          }),
        }),
      }),
      ask({
        approver: other,
        message: openDraftRequest({ mode: "create", profile: team }),
      }),
    ]);

    expect(refused).toMatchObject(refusedWith({ code: "review_too_large" }));
    expect(answer).toMatchObject({ ok: true });
    expect(installed()).toBe(source);
  });

  it.each([
    {
      // As many as a review can show, each being listed old and new.
      label: "every one of its rules",
      tools: { bash: denials({ prefix: "old", count: sparseEntries / 2 }) },
      change: (definition: Definition) => ({
        ...definition,
        tools: { bash: denials({ prefix: "new", count: sparseEntries / 2 }) },
      }),
    },
    {
      label: "the description of one with many custom tools",
      tools: Object.fromEntries(
        // A tool counts its name and its rule.
        Array.from({ length: sparseEntries / 2 }, (_unused, index) => [
          `tool${index}`,
          [{ decision: "deny" } as const],
        ]),
      ),
      change: (definition: Definition) => ({
        ...definition,
        description: "Other",
      }),
    },
  ])(
    "answers another client while it changes $label",
    async ({ tools, change }) => {
      const { target, approver } = await storeHolding({
        source: largeSource({ tools }),
      });
      const other = await approverOn({ target });
      const expected = change(await declared({ approver }));

      const [, answer] = await Promise.all([
        edit({ approver, change }),
        ask({
          approver: other,
          message: openDraftRequest({ mode: "create", profile: team }),
        }),
      ]);

      expect(answer).toMatchObject({ ok: true });
      expect(await declared({ approver })).toEqual(expected);
    },
  );
});

describe("the rules of a draft", { timeout: draftTestTimeoutMs }, () => {
  const base = { description: "Team", extends: [defaultProfile] };
  const sourceOf = (definition: Definition) =>
    JSON.stringify({ profiles: { [team]: definition } });

  it("are all kept when they share a pattern and differ in scope", async () => {
    const definition = {
      ...base,
      tools: {
        bash: [
          { ...deny("a"), cwd: "~/one" },
          { ...deny("a"), cwd: "~/two" },
        ],
      },
      readPaths: [
        { pattern: "~/r", pathMatch: "literal", decision: "deny" },
        { pattern: "~/r", pathMatch: "subtree", decision: "deny" },
      ],
    } satisfies Definition;
    const { approver } = await storeHolding({ source: sourceOf(definition) });
    const description = "Other";

    await edit({ approver, change: (before) => ({ ...before, description }) });

    expect(await declared({ approver })).toEqual({
      ...definition,
      description,
    });
  });

  const definition = {
    ...base,
    tools: { bash: [deny("a")], deploy_tool: [{ decision: "deny" }] },
  } satisfies Definition;
  const source = sourceOf(definition);

  it.each([
    {
      label: "repeats a rule of the same identity",
      section: "bash",
      changed: {
        ...definition,
        tools: { ...definition.tools, bash: [deny("a"), deny("a")] },
      },
    },
    {
      label: "omits every tool of a profile with custom ones",
      section: "customTools",
      changed: { ...definition, tools: undefined },
    },
    {
      label: "omits one custom tool",
      section: "customTools",
      changed: { ...definition, tools: { bash: definition.tools.bash } },
    },
  ])(
    "are refused under their section when the draft $label",
    async ({ section, changed }) => {
      const { approver, installed } = await storeHolding({ source });
      const { draft } = await open({ approver, mode: "edit", profile: team });
      const message: unknown = expect.stringMatching(
        new RegExp(`^${section}: `, "u"),
      );

      const answer = await ask({
        approver,
        message: reviewRequest({
          change: draftChange({ draft: { ...draft, definition: changed } }),
        }),
      });

      expect(answer).toMatchObject(refusedWith({ code: "draft_refused" }));
      expect(answer).toMatchObject({ error: { message } });
      expect(installed()).toBe(source);
    },
  );
});
