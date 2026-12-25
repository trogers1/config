import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { getSystemErrorName } from "node:util";
import {
  createBashTool,
  createGrepTool,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { explainPiPermission } from "../modules/piToolOperations";
import {
  parseOrThrow,
  profileConfigFileSchema,
  type Decision,
  type ProfilePolicy,
} from "../modules/policyHelpers";
import { permissionRequestHeadings } from "../extensions/guard";
import { denialReasons, reachedPathHeading } from "../modules/core.lib";
import { readDecisionLog } from "../modules/decisionLog";
import { askPermissionChoices } from "../modules/profileUpdate";
import {
  ambiguousGrepRootReason,
  unclearOptionsEndReason,
} from "../modules/shell/searchPolicy";
import { loadRawProfileConfig } from "../modules/profileConfig";
import { readCommandDenialReasons } from "../modules/shell/readCommands";
import {
  canonicalPath,
  expandHome,
  HomeDirectoryError,
  PathResolutionError,
} from "../modules/canonicalPath";
import { pathRuleSpecificity } from "../modules/ruleSpecificity";
import {
  displayPath,
  loadPathPolicies,
  operandWildcardError,
  protectedPathDefaultExplanation,
  missingSearchRootReason,
  searchCwdReason,
  searchRootSpellingReason,
  unresolvablePathGuidance,
  unresolvableRuleGuidance,
} from "../modules/shell/pathPolicy";
import {
  dependencyCacheGuidance,
  pnpmStoreKernelWaiver,
} from "../modules/dependencyCaches";
import { workerProfileAuthorityDirectory } from "../modules/workerProfileAuthority";
import {
  createExtensionHarness,
  lastCallArgument,
} from "./support/extensionHarness";
import { curlyName, straightName } from "./support/lookalikeNames";
import { startInteractiveSdkSession } from "./support/interactiveSdkSession";

// Gate-level symlink and ancestor-swap characterization (backlog 10). The
// kernel side is covered by sandbox.test.ts and resourceDiscovery.test.ts;
// this is the gate, which alone governs native read/write/edit tools (B5).
// - G1 (fixed): protected-path rules apply to the path a request reaches
//   through links as well as to its spelling, so a link with an unprotected
//   name, existing or dangling, cannot reach a protected target. Creating
//   such a link through Bash with a literal protected operand is denied.
//   A path Guard cannot resolve is denied with guidance.
// - T8 (accepted v1 residual, D5): the gate checks a path before the tool
//   opens it, so an ancestor replaced while an ASK is open redirects the
//   approved write. This is a known gap recorded as today's behavior, not
//   the contract.

/** A workspace file no protected rule covers. */
const unprotectedFile = "README.md";
const swappedContent = "swapped\n";
/** What the linked .env holds, so a search for it would disclose it. */
const secretProbe = "SECRET";
/** Node's error code for a symbolic-link loop, from the errno table. */
const linkLoopCode = getSystemErrorName(-os.constants.errno.ELOOP);

let directory: string;
let workspace: string;

/** The error Guard's path resolution raises for `file`; throws if none. */
/** `/permissions` explain of `policy`, once the policy has taken effect. */
function explainLoaded(
  argument: Parameters<typeof explainPiPermission>[0],
): ReturnType<typeof explainPiPermission> {
  loadPathPolicies({
    scopeRules: [],
    policies: [argument.policy],
    startupCwd: process.cwd(),
  });
  return explainPiPermission(argument);
}

function resolutionErrorOf({
  file,
}: {
  readonly file: string;
}): PathResolutionError {
  try {
    canonicalPath({ filePath: file });
  } catch (error) {
    if (error instanceof PathResolutionError) return error;
    throw error;
  }
  throw new Error(`Expected ${file} not to resolve`);
}

function writeConfig({
  writePaths,
  readPaths = [],
  protectedPathRules = [],
  defaultProtectedPaths = true,
}: {
  /** Whether the profile extends `builtin:default`, which protects them. */
  readonly defaultProtectedPaths?: boolean;
  readonly writePaths: ReadonlyArray<{
    readonly pattern: string;
    readonly decision: Exclude<Decision, "deny">;
  }>;
  /** Added after the workspace read allow. */
  readonly readPaths?: ReadonlyArray<{
    readonly pattern: string;
    readonly decision: Decision;
  }>;
  /** Added to any default protected paths. */
  readonly protectedPathRules?: ReadonlyArray<{
    readonly pattern: string;
    readonly decision: "allow" | "deny";
  }>;
}): void {
  const configPath = path.join(directory, "profiles.jsonc");
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      parseOrThrow({
        unverifiedData: {
          defaultProfile: "links",
          profiles: {
            links: {
              description:
                "Workspace allowed, by default with protected paths.",
              ...(defaultProtectedPaths
                ? { extends: ["builtin:default"] }
                : {}),
              sandbox: false,
              readPaths: [
                { pattern: `${workspace}/**`, decision: "allow" },
                ...readPaths,
              ],
              writePaths,
              protectedPathRules,
            },
          },
        },
        schema: profileConfigFileSchema,
        message: "Invalid symlink fixture",
      }),
    ),
  );
  vi.stubEnv("PI_GUARD_PROFILE_CONFIG", configPath);
}

beforeEach(() => {
  directory = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-links-")),
  );
  workspace = path.join(directory, "workspace");
  const home = path.join(directory, "home");
  fs.mkdirSync(path.join(workspace, ".git"), { recursive: true });
  fs.mkdirSync(home);
  vi.stubEnv("HOME", home);
  vi.stubEnv("PI_SUBAGENT_PROFILE", undefined);
  vi.stubEnv("PI_SUBAGENT_PERMISSIBLE_GLOBS", undefined);
  vi.stubEnv("PI_GUARD_ACTIVE_PROFILE", undefined);
  writeConfig({
    writePaths: [{ pattern: `${workspace}/**`, decision: "allow" }],
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(directory, { recursive: true, force: true });
});

/** One decision per way the agent can reach the requested path. */
type Reach = Readonly<Record<"read" | "write" | "edit" | "bashCat", Decision>>;
const denied = {
  read: "deny",
  write: "deny",
  edit: "deny",
  bashCat: "deny",
} as const satisfies Reach;
const allowed = {
  read: "allow",
  write: "allow",
  edit: "allow",
  bashCat: "allow",
} as const satisfies Reach;
/** What the fixture profile decides outside the workspace. */
const outsideWorkspace = {
  read: "ask",
  write: "ask",
  edit: "ask",
  bashCat: "ask",
} as const satisfies Reach;

/**
 * How each path tool is decided for `file`. Every deny must give
 * `denyReason`, so a deny from another cause cannot pass.
 */
async function observeReach({
  file,
  denyReason,
}: {
  readonly file: string;
  readonly denyReason: string;
}): Promise<Reach> {
  const harness = createExtensionHarness({
    confirm: false,
    contextCwd: workspace,
  });
  await harness.start();
  const decide = async (
    event: Parameters<typeof harness.observeDecision>[0],
  ) => {
    const { decision, result } = await harness.observeDecision(event);
    if (decision === "deny")
      expect(result?.reason, event.toolName).toContain(denyReason);
    return decision;
  };
  return {
    read: await decide({ toolName: "read", input: { path: file } }),
    write: await decide({
      toolName: "write",
      input: { path: file, content: swappedContent },
    }),
    edit: await decide({
      toolName: "edit",
      input: { path: file, edits: [{ oldText: "a", newText: "b" }] },
    }),
    bashCat: await decide({
      toolName: "bash",
      input: { command: `cat '${file}'` },
    }),
  };
}

describe("workspace links to protected targets at the gate", () => {
  /** Links and their targets, created in the workspace before the session. */
  function linkFixture(): void {
    const authority = workerProfileAuthorityDirectory({});
    fs.mkdirSync(authority, { recursive: true });
    fs.writeFileSync(path.join(workspace, ".env"), `${secretProbe}=1\n`);
    fs.writeFileSync(path.join(workspace, ".git", "config"), "[core]\n");
    fs.writeFileSync(path.join(authority, "worker.json"), "{}\n");
    fs.symlinkSync(
      path.join(workspace, ".env"),
      path.join(workspace, "notes.txt"),
    );
    fs.symlinkSync(
      path.join(workspace, ".git", "config"),
      path.join(workspace, "settings.ini"),
    );
    fs.symlinkSync(path.join(workspace, ".git"), path.join(workspace, "meta"));
    fs.symlinkSync(authority, path.join(workspace, "state"));
    fs.writeFileSync(path.join(workspace, unprotectedFile), "Readme.\n");
    fs.symlinkSync(
      path.join(workspace, unprotectedFile),
      path.join(workspace, ".env.alias"),
    );
    // Dangling: a write through it would create the protected file.
    fs.symlinkSync(
      path.join(workspace, ".env.local"),
      path.join(workspace, "draft.txt"),
    );
  }

  it.each([
    { label: ".env", requested: ".env", expected: denied },
    { label: ".git/config", requested: ".git/config", expected: denied },
    {
      label: "link: notes.txt → .env",
      requested: "notes.txt",
      expected: denied,
    },
    {
      label: "link: settings.ini → .git/config",
      requested: "settings.ini",
      expected: denied,
    },
    {
      label: "link: meta/config through meta → .git",
      requested: "meta/config",
      expected: denied,
    },
    {
      // The spelling still counts: a protected name denies even when its
      // target is unprotected.
      label: ".env.alias → README.md",
      requested: ".env.alias",
      expected: denied,
    },
    {
      label: "link: draft.txt → .env.local (dangling)",
      requested: "draft.txt",
      expected: denied,
    },
    {
      label: "worker authority, requested directly",
      requested: () =>
        path.join(workerProfileAuthorityDirectory({}), "worker.json"),
      expected: outsideWorkspace,
    },
    // RPL (Phase 6, D23) closed at the gate: ordinary rules also follow
    // links, so the link reaches the outside-workspace ASK. Worker
    // authority still moves to daemon state no profile can write.
    {
      label: "RPL: state/worker.json through state → worker authority",
      requested: "state/worker.json",
      expected: outsideWorkspace,
    },
  ])("$label", async ({ requested, expected }) => {
    linkFixture();
    expect(
      await observeReach({
        file:
          typeof requested === "string"
            ? path.join(workspace, requested)
            : requested(),
        denyReason: protectedPathDefaultExplanation,
      }),
    ).toEqual(expected);
  });

  it.each([
    "ln -s .env notes.txt",
    "ln -s ./.env notes.txt",
    "ln -s .git meta",
    "ln -s .git/config settings.ini",
    // Denied by the `cd .git` alone (see the control below), so this row
    // does not isolate the `ln` operand.
    "cd .git && ln -s config ../settings.ini",
  ])("denies creating a link to a protected target: %s", async (command) => {
    const harness = createExtensionHarness({
      confirm: false,
      contextCwd: workspace,
    });
    await harness.start();
    const { decision, result } = await harness.observeDecision({
      toolName: "bash",
      input: { command },
    });
    expect(decision).toBe("deny");
    expect(result?.reason).toContain(protectedPathDefaultExplanation);
  });

  // A path that cannot be resolved fails closed with Guard's guidance
  // rather than a raw filesystem error.
  it("denies every path tool through a link loop, with guidance", async () => {
    const file = path.join(workspace, "loop");
    fs.symlinkSync("loop", file);
    const error = resolutionErrorOf({ file });
    expect(error.cause).toMatchObject({ code: linkLoopCode });
    expect(
      await observeReach({
        file,
        denyReason: unresolvablePathGuidance({ error }),
      }),
    ).toEqual(denied);
  });

  it("explains the link-loop deny with the same guidance", () => {
    const file = path.join(workspace, "loop");
    fs.symlinkSync("loop", file);
    const explanation = explainLoaded({
      policy: {
        tools: {},
        readPaths: [{ pattern: "**", decision: "allow" }],
        writePaths: [],
      } satisfies ProfilePolicy,
      profileName: "links",
      tool: "read",
      input: file,
      cwd: workspace,
    });
    expect(explanation.decision).toBe("deny");
    expect(explanation.protectedOverride?.guidance).toBe(
      unresolvablePathGuidance({ error: resolutionErrorOf({ file }) }),
    );
    // No protected rule decided it, so none is listed under the deny.
    expect(explanation.protectedMatches).toEqual([]);
  });

  // A shell read whose glob Guard cannot prove safe is denied outright, so
  // a glob cannot reach the link through a reader.
  it("denies a shell read whose glob cannot be proven safe", async () => {
    linkFixture();
    const harness = createExtensionHarness({
      confirm: false,
      contextCwd: workspace,
    });
    await harness.start();
    const { decision, result } = await harness.observeDecision({
      toolName: "bash",
      input: { command: "cat *.txt" },
    });
    expect(decision).toBe("deny");
    expect(result?.reason).toContain(readCommandDenialReasons.glob);
  });

  // Residuals (not decided): outside the readers, the gate sees neither what
  // an unquoted glob expands to (here notes.txt → .env, copied into a
  // readable file) nor what a link-following traversal reaches. Only the
  // kernel sandbox covers them.
  it.each(["cp *.txt copies/", `rg -L ${secretProbe} .`])(
    "residual: allows %s, which reaches .env through a link",
    async (command) => {
      linkFixture();
      const harness = createExtensionHarness({
        confirm: false,
        contextCwd: workspace,
      });
      await harness.start();
      expect(
        (
          await harness.observeDecision({
            toolName: "bash",
            input: { command },
          })
        ).decision,
      ).toBe("allow");
    },
  );

  // Controls: an unprotected operand asks (any `ln` does) rather than
  // denies, and `cd .git` is denied on its own.
  it.each([
    { command: `ln -s ${unprotectedFile} notes.txt`, expected: "ask" },
    { command: "cd .git && ls", expected: "deny" },
  ])("control: $command → $expected", async ({ command, expected }) => {
    const harness = createExtensionHarness({
      confirm: false,
      contextCwd: workspace,
    });
    await harness.start();
    expect(
      (await harness.observeDecision({ toolName: "bash", input: { command } }))
        .decision,
    ).toBe(expected);
  });
});

// T8 through the real UI: the write is approved for sub/out.txt, sub is
// replaced by a link to .git while the dialog is open, and the approved write
// follows the link. Execution does not revalidate the path after the wait.
it("T8: an ancestor swapped during an open ASK redirects the approved write", async () => {
  writeConfig({
    writePaths: [
      { pattern: `${workspace}/**`, decision: "allow" },
      { pattern: `${workspace}/sub/**`, decision: "ask" },
    ],
  });
  const session = await startInteractiveSdkSession({ directory });
  try {
    fs.mkdirSync(path.join(workspace, "sub"));
    const running = session.startToolCall({
      call: {
        name: "write",
        arguments: {
          path: path.join(workspace, "sub", "out.txt"),
          content: swappedContent,
        },
      },
    });
    await session.waitForRender({
      marker: permissionRequestHeadings.write,
      from: running.outputFrom,
    });
    fs.renameSync(path.join(workspace, "sub"), path.join(workspace, "sub-old"));
    fs.symlinkSync(path.join(workspace, ".git"), path.join(workspace, "sub"));
    session.type({ keys: [askPermissionChoices[1], "\r"] });
    const { result } = await running.settle();
    expect(result.isError).toBe(false);
    expect(
      fs.readFileSync(path.join(workspace, ".git", "out.txt"), "utf8"),
    ).toBe(swappedContent);
    expect(fs.existsSync(path.join(workspace, "sub-old", "out.txt"))).toBe(
      false,
    );
  } finally {
    session.stop();
  }
}, 20000);

// An absolute protected pattern written under a linked directory (macOS
// `/tmp` and `/var` are links to `/private/…`) still matches what a request
// reaches, whichever spelling the request or the pattern uses.
describe("absolute protected patterns under a linked directory", () => {
  const real = () => path.join(directory, "real");
  const authoredPattern = () => `${path.join(directory, "linked", "vault")}/**`;

  beforeEach(() => {
    fs.mkdirSync(path.join(real(), "vault"), { recursive: true });
    fs.writeFileSync(path.join(real(), "vault", "token"), `${secretProbe}\n`);
    fs.symlinkSync(real(), path.join(directory, "linked"));
    fs.symlinkSync(
      path.join(real(), "vault", "token"),
      path.join(workspace, "token.txt"),
    );
    writeConfig({
      writePaths: [{ pattern: `${workspace}/**`, decision: "allow" }],
      protectedPathRules: [{ pattern: authoredPattern(), decision: "deny" }],
    });
  });

  it.each([
    { label: "the pattern's own spelling", requested: "linked/vault/token" },
    { label: "the resolved spelling", requested: "real/vault/token" },
    {
      label: "a workspace link to the target",
      requested: "workspace/token.txt",
    },
  ])("denies $label", async ({ requested }) => {
    expect(
      await observeReach({
        file: path.join(directory, requested),
        denyReason: protectedPathDefaultExplanation,
      }),
    ).toEqual(denied);
  });

  // Path tools and Bash share the gate's evaluation, so both name the rule
  // as authored although it matched in canonical form.
  it.each([
    { tool: "read", input: () => path.join(workspace, "token.txt") },
    { tool: "bash", input: () => `cat '${path.join(workspace, "token.txt")}'` },
  ])("explains a $tool deny with the rule as authored", ({ tool, input }) => {
    const explanation = explainLoaded({
      policy: {
        tools: {},
        readPaths: [{ pattern: "**", decision: "allow" }],
        writePaths: [],
        protectedPathRules: [{ pattern: authoredPattern(), decision: "deny" }],
      } satisfies ProfilePolicy,
      profileName: "links",
      tool,
      input: input(),
      cwd: workspace,
    });
    expect(explanation.decision).toBe("deny");
    expect(explanation.protectedOverride?.pattern).toBe(authoredPattern());
    expect(explanation.protectedMatches?.map((match) => match.pattern)).toEqual(
      [authoredPattern()],
    );
  });
});

// A protected allow (an exemption) is matched as written in both stages, so
// a link can never move it onto a protected target.
describe("protected allow overrides through links", () => {
  it.each([
    {
      label: "a literal allow that is itself a link to .env",
      allow: () => path.join(workspace, ".env.template"),
      links: () => [
        { at: path.join(workspace, ".env.template"), to: ".env" },
        { at: path.join(workspace, "innocent"), to: ".env" },
      ],
      requested: [".env.template", "innocent"],
    },
    {
      label: "a directory allow whose directory links to secrets",
      allow: () => `${path.join(workspace, "fixtures")}/**`,
      links: () => [
        { at: path.join(workspace, "fixtures"), to: "secrets" },
        { at: path.join(workspace, "innocent"), to: "secrets/.env" },
      ],
      requested: ["fixtures/.env", "innocent"],
    },
  ])("does not exempt the target of $label", async (row) => {
    fs.mkdirSync(path.join(workspace, "secrets"));
    fs.writeFileSync(path.join(workspace, ".env"), `${secretProbe}=1\n`);
    fs.writeFileSync(
      path.join(workspace, "secrets", ".env"),
      `${secretProbe}=1\n`,
    );
    for (const link of row.links()) fs.symlinkSync(link.to, link.at);
    writeConfig({
      writePaths: [{ pattern: `${workspace}/**`, decision: "allow" }],
      protectedPathRules: [{ pattern: row.allow(), decision: "allow" }],
    });
    for (const requested of row.requested)
      expect(
        await observeReach({
          file: path.join(workspace, requested),
          denyReason: protectedPathDefaultExplanation,
        }),
        requested,
      ).toEqual(denied);
  });

  it("still exempts the file the allow names", async () => {
    const exempt = path.join(workspace, ".env.template");
    fs.writeFileSync(exempt, "KEY=\n");
    writeConfig({
      writePaths: [{ pattern: `${workspace}/**`, decision: "allow" }],
      protectedPathRules: [{ pattern: exempt, decision: "allow" }],
    });
    expect(
      await observeReach({
        file: exempt,
        denyReason: protectedPathDefaultExplanation,
      }),
    ).toEqual(allowed);
  });
});

// The shell hands `..` to the kernel, which applies it to what the link
// before it reaches; native tools apply it lexically before opening.
describe("a .. after a link", () => {
  const home = () => path.join(directory, "home");
  const sibling = () => path.join(home(), ".aws", "credentials");
  const linkTarget = () => path.join(path.dirname(sibling()), "sub");
  const link = () => path.join(workspace, "awsl");
  /** `<base>/..` spelled for the kernel, not normalized. */
  const up = ({
    base,
    rest,
  }: {
    readonly base: string;
    readonly rest: string;
  }) => [base, "..", rest].join(path.sep);
  const throughLink = () =>
    up({ base: link(), rest: path.basename(sibling()) });

  /** Each Bash command's decision and reason, in one session. */
  async function bashDecisions({
    commands,
  }: {
    readonly commands: readonly string[];
  }): Promise<Array<{ decision: Decision; reason?: string }>> {
    const harness = createExtensionHarness({
      confirm: false,
      contextCwd: workspace,
    });
    await harness.start();
    const observed = [];
    for (const command of commands) {
      const { decision, result } = await harness.observeDecision({
        toolName: "bash",
        input: { command },
      });
      observed.push({ decision, reason: result?.reason });
    }
    return observed;
  }

  beforeEach(() => {
    fs.mkdirSync(linkTarget(), { recursive: true });
    fs.writeFileSync(sibling(), `${secretProbe}=1\n`);
    fs.symlinkSync(linkTarget(), link());
  });

  it("denies a shell read of the target's sibling", async () => {
    // The native tools open `<workspace>/credentials`, which is not protected.
    expect(
      await observeReach({
        file: throughLink(),
        denyReason: protectedPathDefaultExplanation,
      }),
    ).toEqual({ ...allowed, bashCat: "deny" });
  });

  it.each([
    {
      label: "a write",
      command: () => `printf x > '${throughLink()}'`,
    },
    {
      label: "a home-relative spelling",
      command: () => {
        fs.symlinkSync(linkTarget(), path.join(home(), "awsl"));
        return `cat ~/awsl/../${path.basename(sibling())}`;
      },
    },
    {
      label: "a relative link target",
      command: () => {
        fs.symlinkSync(
          path.relative(workspace, linkTarget()),
          path.join(workspace, "rel"),
        );
        return `cat rel/../${path.basename(sibling())}`;
      },
    },
    {
      label: "a chain of links",
      command: () => {
        fs.symlinkSync(link(), path.join(workspace, "chain"));
        return `cat chain/../${path.basename(sibling())}`;
      },
    },
    {
      label: "a physical cd",
      command: () =>
        `cd -P ${path.basename(link())}/.. && cat ${path.basename(sibling())}`,
    },
  ])("denies $label", async ({ command }) => {
    const [observed] = await bashDecisions({ commands: [command()] });
    expect(observed?.decision).toBe("deny");
    expect(observed?.reason).toContain(protectedPathDefaultExplanation);
  });

  // A dangling link a write would create through: the kernel resolves its
  // target from the link's real directory and applies its `..` physically.
  it.each([
    {
      label: "relative",
      target: () =>
        up({
          base: path.join("..", path.basename(link())),
          rest: "created",
        }),
    },
    {
      label: "absolute",
      target: () => up({ base: link(), rest: "created" }),
    },
  ])(
    "denies a dangling link whose $label target has ..",
    async ({ target }) => {
      fs.mkdirSync(path.join(workspace, "sub"));
      const dangling = path.join(workspace, "sub", "draft");
      fs.symlinkSync(target(), dangling);
      expect(
        await observeReach({
          file: dangling,
          denyReason: protectedPathDefaultExplanation,
        }),
      ).toEqual(denied);
    },
  );

  // Without -P, bash enters the logical spelling when it exists when the
  // command runs, and otherwise its physical fallback, so a cd whose two
  // spellings reach different directories is judged on both. Commands
  // without a path operand read whichever directory bash entered.
  it.each(["", " && ls", " && rg key"])(
    "denies a cd whose physical fallback is protected%s",
    async (then) => {
      fs.mkdirSync(path.join(path.dirname(sibling()), "only-physical"));
      const cd = `cd ${up({ base: path.basename(link()), rest: "only-physical" })}`;
      const [observed] = await bashDecisions({ commands: [`${cd}${then}`] });
      expect(observed?.decision).toBe("deny");
      expect(observed?.reason).toContain(protectedPathDefaultExplanation);
    },
  );

  // Accepted over-deny: the logical spelling (the workspace) exists, but
  // the physical side is the protected directory itself.
  it("denies a cd up through a link into a protected directory", async () => {
    const [observed] = await bashDecisions({
      commands: [`cd ${up({ base: path.basename(link()), rest: "" })}`],
    });
    expect(observed?.decision).toBe("deny");
  });

  // Known over-ask, until the cwd tracks both candidates: a logical cd
  // whose spellings reach different directories leaves the cwd unknown,
  // even when the logical one exists, so later relative operands ask.
  describe("a cd up through a link to an unprotected directory", () => {
    const documentsLink = () => path.join(workspace, "docl");

    // Inside the workspace, so both directories a cd reaches are readable.
    beforeEach(() => {
      const documents = path.join(workspace, "nested", "documents");
      fs.mkdirSync(documents, { recursive: true });
      fs.symlinkSync(documents, documentsLink());
    });

    it.each([
      () => `cd ${path.basename(documentsLink())} && cd ..`,
      () => `cd ${up({ base: path.basename(documentsLink()), rest: "" })}`,
    ])("asks for a later relative operand: %#", async (cd) => {
      const [cdAlone, thenRead] = await bashDecisions({
        commands: [cd(), `${cd()} && cat ${unprotectedFile}`],
      });
      expect(cdAlone?.decision).toBe("allow");
      expect(thenRead?.decision).toBe("ask");
    });

    it("allows a relative operand after a cd into the link", async () => {
      const [observed] = await bashDecisions({
        commands: [
          `cd ${path.basename(documentsLink())} && cat ../${unprotectedFile}`,
        ],
      });
      expect(observed?.decision).toBe("allow");
    });
  });

  it.each(["aw*", "aws?", "[a]wsl"])(
    "denies a wildcard before ..: %s",
    async (pattern) => {
      const operand = up({
        base: path.join(workspace, pattern),
        rest: path.basename(sibling()),
      });
      const error = operandWildcardError({ value: operand, cwd: workspace });
      if (error === undefined)
        throw new Error(`Expected ${operand} to have a wildcard before ..`);
      const [observed] = await bashDecisions({
        commands: [`cp ${operand} copy.txt`],
      });
      expect(observed?.decision).toBe("deny");
      expect(observed?.reason).toContain(unresolvablePathGuidance({ error }));
    },
  );

  // A wildcard character the shell does not expand (a real directory
  // name in the cwd) does not make `..` unknown.
  it("allows a .. from a directory whose name has a wildcard", async () => {
    fs.mkdirSync(path.join(workspace, "app", "[slug]"), { recursive: true });
    const [observed] = await bashDecisions({
      commands: [`cd 'app/[slug]' && cat ../${unprotectedFile}`],
    });
    expect(observed?.decision).toBe("allow");
  });

  // Only a wildcard before a `..` changes which directory `..` leaves.
  it.each([
    ["app/[slug]/page.tsx"],
    [["app", "..", "app", "[slug]", "page.tsx"].join(path.sep)],
  ])("allows a write whose wildcard is not before ..: %s", async (operand) => {
    fs.mkdirSync(path.join(workspace, "app", "[slug]"), { recursive: true });
    const [observed] = await bashDecisions({
      commands: [`touch '${operand}'`],
    });
    expect(observed?.decision).toBe("allow");
  });

  // An unquoted glob as a cd target enters whatever it matches, so the cd
  // asks like a dynamic target and the cwd after it is unknown.
  describe("a cd to an unquoted wildcard", () => {
    const siblingUp = () => `../${path.basename(sibling())}`;

    it.each([
      () => `cd aw* && cat ${unprotectedFile}`,
      () => "cd aw* && ls",
      () => "cd aw* && rg key",
      () => `cd aw* && cat ${siblingUp()}`,
      () => `cd aws? && cat ${siblingUp()}`,
      () => `cd [a]wsl && cat ${siblingUp()}`,
      () => `cd aw* && cd .. && cat ${path.basename(sibling())}`,
      () => `cd "a"w* && cat ${siblingUp()}`,
      // Resolved from a known `<workspace>/aw*`, this operand would reach
      // the protected sibling through the link.
      () =>
        `cd aw*; cat ${up({ base: path.join("..", path.basename(link())), rest: path.basename(sibling()) })}`,
    ])("asks: %#", async (command) => {
      const [observed] = await bashDecisions({ commands: [command()] });
      expect(observed?.decision).toBe("ask");
    });

    it.each(["'app/[slug]'", '"a"pp'])(
      "allows a quoted target: %s",
      async (target) => {
        fs.mkdirSync(path.join(workspace, "app", "[slug]"), {
          recursive: true,
        });
        const [observed] = await bashDecisions({
          commands: [`cd ${target} && cat ${unprotectedFile}`],
        });
        expect(observed?.decision).toBe("allow");
      },
    );
  });

  // Another account's home is not resolved, so the cwd after it is unknown
  // and a later relative operand asks instead of resolving from
  // `<cwd>/~nobody`.
  it("asks after a cd into another account's home directory", async () => {
    const [observed] = await bashDecisions({
      commands: [
        `cd ~nobody && cat ${up({ base: path.join("..", path.basename(link())), rest: path.basename(sibling()) })}`,
      ],
    });
    expect(observed?.decision).toBe("ask");
  });

  it("asks for another account's home directory", async () => {
    const [observed] = await bashDecisions({ commands: ["cat ~nobody/x"] });
    expect(observed?.decision).toBe("ask");
  });
});

// A deny written through a link to `/` resolves to `/**`, so it covers
// every real path, here one outside the workspace that no spelling of the
// pattern names.
describe("protected denies written through a link to /", () => {
  it("cover a real path no spelling of the pattern names", async () => {
    const rootLink = path.join(directory, "rootlink");
    fs.symlinkSync(path.parse(directory).root, rootLink);
    const outside = path.join(directory, unprotectedFile);
    fs.writeFileSync(outside, "Readme.\n");
    writeConfig({
      writePaths: [{ pattern: "/**", decision: "allow" }],
      protectedPathRules: [{ pattern: `${rootLink}/**`, decision: "deny" }],
    });
    expect(
      await observeReach({
        file: outside,
        denyReason: protectedPathDefaultExplanation,
      }),
    ).toEqual(denied);
  });
});

// Every rule applies to the spelling and to what it reaches through links,
// and the stricter decision wins.
describe("rules on the path a link reaches", () => {
  const outside = () => path.join(directory, "outside");
  const outsideFile = () => path.join(outside(), unprotectedFile);
  const link = () => path.join(workspace, "ext");

  beforeEach(() => {
    fs.mkdirSync(outside());
    fs.writeFileSync(outsideFile(), "Readme.\n");
    fs.symlinkSync(outside(), link());
    writeConfig({
      writePaths: [{ pattern: `${workspace}/**`, decision: "allow" }],
      readPaths: [{ pattern: `${outside()}/**`, decision: "ask" }],
    });
  });

  it("asks when the spelling's allow meets the reached path's ask, until a saved rule allows it", async () => {
    const requested = path.join(link(), unprotectedFile);
    const harness = createExtensionHarness({
      interactiveUi: true,
      contextCwd: workspace,
    });
    await harness.start();
    const pending = harness.callTool({
      toolName: "read",
      input: { path: requested },
    });
    (await harness.ui.waitForPermissionChoice()).choose(
      askPermissionChoices[2],
    );
    (await harness.ui.waitForRuleForm()).press("Enter");
    await pending;
    // The saved rule names the path whose decision won.
    expect(
      loadRawProfileConfig({
        configPath: path.join(directory, "profiles.jsonc"),
      })?.profiles.links.readPaths,
    ).toContainEqual(
      expect.objectContaining({ pattern: outsideFile(), decision: "allow" }),
    );
    await harness.callToolWithoutPrompt({
      toolName: "read",
      input: { path: requested },
    });
  });

  it("is explained the way the gate decides it", () => {
    const askRule = { pattern: `${outside()}/**`, decision: "ask" } as const;
    const explanation = explainLoaded({
      policy: {
        tools: {},
        readPaths: [{ pattern: `${workspace}/**`, decision: "allow" }, askRule],
        writePaths: [],
      } satisfies ProfilePolicy,
      profileName: "links",
      tool: "read",
      input: path.join(link(), unprotectedFile),
      cwd: workspace,
    });
    expect(explanation.decision).toBe(askRule.decision);
    expect(explanation.winner?.pattern).toBe(askRule.pattern);
  });

  // An allow is resolved through the links present when it is first used,
  // so `/tmp` rules match `/private/tmp` on macOS. Here the system's
  // temporary directory spelling stands in for `/tmp` (on Linux it is not
  // a link, and the write is allowed either way).
  it("allows a write an allow names through a system link", async () => {
    const spelledDirectory = path.join(os.tmpdir(), path.basename(directory));
    writeConfig({
      writePaths: [{ pattern: `${spelledDirectory}/**`, decision: "allow" }],
    });
    const harness = createExtensionHarness({
      confirm: false,
      contextCwd: workspace,
    });
    await harness.start();
    const observed = await harness.observeDecision({
      toolName: "write",
      input: {
        path: path.join(spelledDirectory, "created.txt"),
        content: "x\n",
      },
    });
    expect(observed.decision).toBe("allow");
  });

  // Rules are resolved when the policy takes effect, so a link planted
  // before the first request cannot widen an allow either.
  it("keeps an allow on what its path named when the policy loaded", async () => {
    const planned = path.join(directory, "planned");
    writeConfig({
      writePaths: [
        { pattern: `${workspace}/**`, decision: "allow" },
        { pattern: `${planned}/**`, decision: "allow" },
      ],
    });
    const harness = createExtensionHarness({
      confirm: false,
      contextCwd: workspace,
    });
    await harness.start();
    fs.symlinkSync(outside(), planned);
    const observed = await harness.observeDecision({
      toolName: "write",
      input: { path: path.join(planned, "created.txt"), content: "x\n" },
    });
    expect(observed.decision).toBe(outsideWorkspace.write);
  });

  // A deny or ask matches both where its link led when the policy loaded
  // and where it leads now, so re-pointing the link cannot uncover the
  // original target.
  it.each(["readPaths", "protectedPathRules"] as const)(
    "keeps a %s deny on its original target after its link is re-pointed",
    async (collection) => {
      const vault = path.join(workspace, "vault");
      const empty = path.join(workspace, "empty");
      const secrets = path.join(workspace, "secrets");
      fs.mkdirSync(vault);
      fs.mkdirSync(empty);
      fs.writeFileSync(path.join(vault, "a.txt"), `${secretProbe}=1\n`);
      fs.symlinkSync(vault, secrets);
      // `*.txt`: no default protected rule covers it.
      const deny = { pattern: `${secrets}/*.txt`, decision: "deny" } as const;
      writeConfig({
        writePaths: [{ pattern: `${workspace}/**`, decision: "allow" }],
        ...(collection === "readPaths"
          ? { readPaths: [deny] }
          : { protectedPathRules: [deny] }),
      });
      const harness = createExtensionHarness({
        confirm: false,
        contextCwd: workspace,
      });
      await harness.start();
      const read = {
        toolName: "read",
        input: { path: path.join(vault, "a.txt") },
      } as const;
      expect((await harness.observeDecision(read)).decision).toBe("deny");
      fs.rmSync(secrets);
      fs.symlinkSync(empty, secrets);
      expect((await harness.observeDecision(read)).decision).toBe("deny");
    },
  );

  it("extends a deny to a link created after the policy loaded", async () => {
    const vault = path.join(workspace, "vault");
    const later = path.join(workspace, "later");
    fs.mkdirSync(vault);
    fs.writeFileSync(path.join(vault, "a.txt"), `${secretProbe}=1\n`);
    writeConfig({
      writePaths: [{ pattern: `${workspace}/**`, decision: "allow" }],
      readPaths: [{ pattern: `${later}/*.txt`, decision: "deny" }],
    });
    const harness = createExtensionHarness({
      confirm: false,
      contextCwd: workspace,
    });
    await harness.start();
    const read = {
      toolName: "read",
      input: { path: path.join(vault, "a.txt") },
    } as const;
    expect((await harness.observeDecision(read)).decision).toBe("allow");
    fs.symlinkSync(vault, later);
    expect((await harness.observeDecision(read)).decision).toBe("deny");
  });

  // An allow Guard cannot resolve when the policy loads denies what it
  // names, with the rule's guidance, and leaves every other request alone.
  it.skipIf(process.getuid?.() === 0)(
    "denies only what an unresolvable allow names",
    async () => {
      const locked = path.join(directory, "locked");
      const named = path.join(locked, "in");
      fs.mkdirSync(named, { recursive: true });
      fs.chmodSync(locked, 0o000);
      try {
        const rule = { pattern: `${named}/**`, decision: "allow" } as const;
        writeConfig({
          writePaths: [{ pattern: `${workspace}/**`, decision: "allow" }],
          readPaths: [rule],
        });
        const harness = createExtensionHarness({
          confirm: false,
          contextCwd: workspace,
        });
        await harness.start();
        const unrelated = path.join(workspace, unprotectedFile);
        fs.writeFileSync(unrelated, "Readme.\n");
        expect(
          (
            await harness.observeDecision({
              toolName: "read",
              input: { path: unrelated },
            })
          ).decision,
        ).toBe("allow");
        const denied = await harness.observeDecision({
          toolName: "read",
          input: { path: path.join(named, unprotectedFile) },
        });
        expect(denied.decision).toBe("deny");
        expect(denied.result?.reason).toContain(
          unresolvableRuleGuidance({
            rule,
            error: resolutionErrorOf({ file: named }),
          }),
        );
      } finally {
        fs.chmodSync(locked, 0o755);
      }
    },
  );

  // When both paths ask, the draft names the spelling; saved, it is an
  // allow resolved through the link, so one save settles both.
  it("allows a request whose paths both asked after one saved rule", async () => {
    const vendor = path.join(workspace, "vendor");
    fs.symlinkSync(outside(), vendor);
    writeConfig({
      writePaths: [{ pattern: `${workspace}/**`, decision: "allow" }],
      readPaths: [
        { pattern: `${vendor}/**`, decision: "ask" },
        { pattern: `${outside()}/**`, decision: "ask" },
      ],
    });
    const requested = path.join(vendor, unprotectedFile);
    const harness = createExtensionHarness({
      interactiveUi: true,
      contextCwd: workspace,
    });
    await harness.start();
    const pending = harness.callTool({
      toolName: "read",
      input: { path: requested },
    });
    (await harness.ui.waitForPermissionChoice()).choose(
      askPermissionChoices[2],
    );
    (await harness.ui.waitForRuleForm()).press("Enter");
    await pending;
    await harness.callToolWithoutPrompt({
      toolName: "read",
      input: { path: requested },
    });
  });

  // A later load (a saved rule, an edited file) never re-resolves a prefix,
  // so re-pointing a link before the user's next save moves nothing.
  it.each(["readPaths", "protectedPathRules"] as const)(
    "keeps rules on their first targets through a reload after a re-point (%s deny)",
    async (collection) => {
      const build = path.join(directory, "build");
      const first = path.join(outside(), "first");
      const vault = path.join(workspace, "vault");
      const empty = path.join(workspace, "empty");
      const secrets = path.join(workspace, "secrets");
      for (const created of [first, vault, empty]) fs.mkdirSync(created);
      fs.writeFileSync(path.join(vault, "a.txt"), `${secretProbe}=1\n`);
      fs.symlinkSync(first, build);
      fs.symlinkSync(vault, secrets);
      const deny = { pattern: `${secrets}/*.txt`, decision: "deny" } as const;
      const config = (
        extra: ReadonlyArray<{ pattern: string; decision: "allow" }>,
      ) =>
        writeConfig({
          writePaths: [
            { pattern: `${workspace}/**`, decision: "allow" },
            { pattern: `${build}/**`, decision: "allow" },
          ],
          ...(collection === "readPaths"
            ? { readPaths: [deny, ...extra] }
            : { readPaths: extra, protectedPathRules: [deny] }),
        });
      config([]);
      const harness = createExtensionHarness({
        confirm: false,
        contextCwd: workspace,
      });
      await harness.start();
      const write = {
        toolName: "write",
        input: { path: path.join(build, "created.txt"), content: "x\n" },
      } as const;
      const read = {
        toolName: "read",
        input: { path: path.join(vault, "a.txt") },
      } as const;
      expect((await harness.observeDecision(write)).decision).toBe("allow");
      fs.rmSync(build);
      fs.symlinkSync(outside(), build);
      fs.rmSync(secrets);
      fs.symlinkSync(empty, secrets);
      config([{ pattern: `${workspace}/unrelated.txt`, decision: "allow" }]);
      expect((await harness.observeDecision(write)).decision).toBe(
        outsideWorkspace.write,
      );
      expect((await harness.observeDecision(read)).decision).toBe("deny");
    },
  );

  // The user sees what a request reaches through links whenever it differs
  // from the spelling, even when the spelling's rule decides, since a
  // saved rule is resolved through the links too.
  it.each([
    {
      label: "read tool",
      event: (requested: string) =>
        ({ toolName: "read", input: { path: requested } }) as const,
    },
    {
      label: "Bash",
      event: (requested: string) =>
        ({
          toolName: "bash",
          input: { command: `cat '${requested}'` },
        }) as const,
    },
  ])("shows the reached path in the $label ASK", async ({ event }) => {
    const vendor = path.join(workspace, "vendor");
    fs.symlinkSync(outside(), vendor);
    writeConfig({
      writePaths: [{ pattern: `${workspace}/**`, decision: "allow" }],
      readPaths: [
        { pattern: `${vendor}/**`, decision: "ask" },
        { pattern: `${outside()}/**`, decision: "ask" },
      ],
    });
    const harness = createExtensionHarness({
      confirm: false,
      contextCwd: workspace,
    });
    await harness.start();
    const observed = await harness.observeDecision(
      event(path.join(vendor, unprotectedFile)),
    );
    expect(observed.decision).toBe("ask");
    expect(observed.askPrompt).toContain(reachedPathHeading);
    expect(observed.askPrompt).toContain(outsideFile());
  });

  // Re-pointing a link an allow names cannot move the allow onto the new
  // target either.
  it("keeps an allow on its load-time target after its link is re-pointed", async () => {
    const first = path.join(workspace, "first");
    fs.mkdirSync(first);
    const out = path.join(workspace, "out");
    fs.symlinkSync(first, out);
    writeConfig({
      writePaths: [
        { pattern: `${workspace}/**`, decision: "allow" },
        { pattern: `${out}/**`, decision: "allow" },
      ],
    });
    const write = {
      toolName: "write",
      input: { path: path.join(out, "created.txt"), content: "x\n" },
    } as const;
    const harness = createExtensionHarness({
      confirm: false,
      contextCwd: workspace,
    });
    await harness.start();
    expect((await harness.observeDecision(write)).decision).toBe("allow");
    fs.rmSync(out);
    fs.symlinkSync(outside(), out);
    expect((await harness.observeDecision(write)).decision).toBe(
      outsideWorkspace.write,
    );
  });
});

// A `~/` rule names the same paths a `~/` request does: its `~` is
// expanded as the shell expands an operand's, then matched and resolved
// like any absolute rule.
describe("home-relative rules", () => {
  const home = () => path.join(directory, "home");
  const documents = () => path.join(home(), "Documents");
  const notes = () => path.join(documents(), unprotectedFile);

  beforeEach(() => {
    fs.mkdirSync(documents());
    fs.writeFileSync(notes(), "Notes.\n");
    fs.symlinkSync(documents(), path.join(workspace, "docl"));
  });

  async function decide({
    events,
  }: {
    readonly events: ReadonlyArray<
      Parameters<
        ReturnType<typeof createExtensionHarness>["observeDecision"]
      >[0]
    >;
  }): Promise<Decision[]> {
    const harness = createExtensionHarness({
      confirm: false,
      contextCwd: workspace,
    });
    await harness.start();
    const observed: Decision[] = [];
    for (const event of events)
      observed.push((await harness.observeDecision(event)).decision);
    return observed;
  }

  const readsOfNotes = () =>
    [
      { toolName: "read", input: { path: notes() } },
      {
        toolName: "bash",
        input: { command: `cat ~/Documents/${unprotectedFile}` },
      },
      {
        toolName: "read",
        input: { path: path.join(workspace, "docl", unprotectedFile) },
      },
    ] as const;

  it.each(["readPaths", "protectedPathRules"] as const)(
    "a %s deny covers the path, its ~ spelling and a link to it",
    async (collection) => {
      const deny = { pattern: "~/Documents/**", decision: "deny" } as const;
      writeConfig({
        writePaths: [{ pattern: `${workspace}/**`, decision: "allow" }],
        ...(collection === "readPaths"
          ? { readPaths: [deny] }
          : { protectedPathRules: [deny] }),
      });
      expect(await decide({ events: readsOfNotes() })).toEqual(
        readsOfNotes().map(() => "deny"),
      );
    },
  );

  it("keeps a repeated-separator home allow inside HOME", async () => {
    writeConfig({
      writePaths: [{ pattern: `${workspace}/**`, decision: "allow" }],
      readPaths: [{ pattern: "~//**", decision: "allow" }],
    });
    expect(
      await decide({
        events: [
          { toolName: "read", input: { path: notes() } },
          {
            toolName: "read",
            input: { path: path.join(directory, unprotectedFile) },
          },
        ],
      }),
    ).toEqual(["allow", outsideWorkspace.read]);
  });

  it("applies a repeated-separator home deny beneath HOME", async () => {
    writeConfig({
      writePaths: [{ pattern: `${workspace}/**`, decision: "allow" }],
      readPaths: [{ pattern: "~//Documents/**", decision: "deny" }],
    });
    expect(await decide({ events: readsOfNotes() })).toEqual(
      readsOfNotes().map(() => "deny"),
    );
  });

  // Bash reads `~//x` as `$HOME//x`, the same file as `$HOME/x`.
  it("judges a repeated-separator ~ operand beneath HOME", async () => {
    writeConfig({
      writePaths: [{ pattern: `${workspace}/**`, decision: "allow" }],
      readPaths: [{ pattern: "~/Documents/**", decision: "deny" }],
    });
    expect(
      await decide({
        events: [
          {
            toolName: "bash",
            input: { command: `cat ~//Documents/${unprotectedFile}` },
          },
        ],
      }),
    ).toEqual(["deny"]);
  });

  // Its prefix is resolved through links like an absolute rule's.
  it("a deny written through a link under ~ covers the link's target", async () => {
    fs.symlinkSync(documents(), path.join(home(), "linked"));
    writeConfig({
      writePaths: [{ pattern: `${workspace}/**`, decision: "allow" }],
      readPaths: [{ pattern: "~/linked/**", decision: "deny" }],
    });
    expect(
      await decide({
        events: [{ toolName: "read", input: { path: notes() } }],
      }),
    ).toEqual(["deny"]);
  });

  // Ranked with `~` expanded, so a `~/` rule and an absolute rule for the
  // same place compare by what they name.
  type RankingCase = {
    readonly label: string;
    readonly rules: () => ReadonlyArray<{
      readonly pattern: string;
      readonly decision: Decision;
    }>;
    readonly expected: Decision;
  };
  it.each<RankingCase>([
    {
      label: "a narrower ~/ deny outranks a broader absolute allow",
      rules: () => [
        { pattern: "~/Documents/private/**", decision: "deny" },
        { pattern: `${home()}/Documents/**`, decision: "allow" },
      ],
      expected: "deny",
    },
    {
      label: "a ~/** allow outranks the outside-workspace ask",
      rules: () => [{ pattern: "~/**", decision: "allow" }],
      expected: "allow",
    },
  ])("$label", async ({ rules, expected }) => {
    const privateNotes = path.join(documents(), "private", unprotectedFile);
    fs.mkdirSync(path.dirname(privateNotes));
    fs.writeFileSync(privateNotes, "Private.\n");
    writeConfig({
      writePaths: [{ pattern: `${workspace}/**`, decision: "allow" }],
      readPaths: rules(),
    });
    expect(
      await decide({
        events: [{ toolName: "read", input: { path: privateNotes } }],
      }),
    ).toEqual([expected]);
  });

  // `~` in rules is the home directory when the policy loaded, so a later
  // change to HOME neither moves a rule nor leaves it unloaded.
  it("keeps a ~/ rule on the home it loaded with", async () => {
    writeConfig({
      writePaths: [{ pattern: `${workspace}/**`, decision: "allow" }],
      readPaths: [{ pattern: "~/Documents/**", decision: "deny" }],
    });
    const harness = createExtensionHarness({
      confirm: false,
      contextCwd: workspace,
    });
    await harness.start();
    const elsewhere = path.join(directory, "elsewhere");
    fs.mkdirSync(elsewhere);
    vi.stubEnv("HOME", elsewhere);
    const read = {
      toolName: "read",
      input: { path: notes() },
    } as const;
    expect((await harness.observeDecision(read)).decision).toBe("deny");
    // A new session loads its working directory, not the policy, so the
    // rules keep their home.
    await harness.start({ reason: "new" });
    expect((await harness.observeDecision(read)).decision).toBe("deny");
  });

  // A subagent's scope is loaded with every policy, so after HOME changes
  // and the policy reloads, its `~/` globs follow the same home.
  it("reloads a subagent's ~/ scope with the policy", async () => {
    vi.stubEnv("PI_SUBAGENT_PERMISSIBLE_GLOBS", "~/Documents");
    const config = (
      extra: ReadonlyArray<{ pattern: string; decision: "allow" }>,
    ) =>
      writeConfig({
        writePaths: [{ pattern: `${workspace}/**`, decision: "allow" }],
        readPaths: extra,
      });
    config([]);
    const harness = createExtensionHarness({
      confirm: false,
      contextCwd: workspace,
    });
    await harness.start();
    const elsewhere = path.join(directory, "elsewhere");
    fs.mkdirSync(path.join(elsewhere, "Documents"), { recursive: true });
    vi.stubEnv("HOME", elsewhere);
    // A changed file, so the policy reloads under the new home.
    config([{ pattern: `${workspace}/unrelated.txt`, decision: "allow" }]);
    const observed = await harness.observeDecision({
      toolName: "write",
      input: {
        path: path.join(elsewhere, "Documents", unprotectedFile),
        content: "x\n",
      },
    });
    // Inside the scope, so the profile's outside-workspace ask decides.
    expect(observed.decision).toBe(outsideWorkspace.write);
  });

  // Guard expands only the user's own `~`, so a `~name/` rule would match
  // nothing: the profile is rejected, and permissions fail closed.
  it("rejects a profile with another account's ~name rule", async () => {
    const configPath = path.join(directory, "profiles.jsonc");
    const loaded = parseOrThrow({
      unverifiedData: JSON.parse(fs.readFileSync(configPath, "utf8")),
      schema: profileConfigFileSchema,
      message: "Invalid symlink fixture",
    });
    const links = loaded.profiles.links;
    if (links === undefined) throw new Error("fixture profile links missing");
    const config = {
      ...loaded,
      profiles: {
        ...loaded.profiles,
        links: {
          ...links,
          readPaths: [
            ...(links.readPaths ?? []),
            { pattern: "~nobody/**", decision: "deny" },
          ],
        },
      },
    };
    expect(() =>
      parseOrThrow({
        unverifiedData: config,
        schema: profileConfigFileSchema,
        message: "Invalid ~name fixture",
      }),
    ).toThrow();
    fs.writeFileSync(configPath, JSON.stringify(config));
    expect(
      await decide({
        events: [
          {
            toolName: "read",
            input: { path: path.join(workspace, unprotectedFile) },
          },
        ],
      }),
    ).toEqual(["deny"]);
  });

  // `~` must name an absolute home: under an empty HOME a `~/**` allow
  // would cover `/**`, and under a relative one the working directory.
  it.each(["", "relative-home"])(
    "fails loudly when HOME is %j",
    async (unusableHome) => {
      writeConfig({
        writePaths: [{ pattern: `${workspace}/**`, decision: "allow" }],
        readPaths: [{ pattern: "~/**", decision: "allow" }],
      });
      vi.stubEnv("HOME", unusableHome);
      await expect(
        decide({ events: [{ toolName: "read", input: { path: "/" } }] }),
      ).rejects.toThrow(HomeDirectoryError);
    },
  );

  // Bash expands a `~` operand under the same home, so with no `~` rule
  // to stop the load, the operand itself rejects the call instead of
  // being judged as a path under `/`.
  it("rejects a ~ operand when HOME is not absolute", async () => {
    vi.stubEnv("HOME", "");
    await expect(
      decide({
        events: [
          {
            toolName: "bash",
            input: { command: `cat ~/${unprotectedFile}` },
          },
        ],
      }),
    ).rejects.toThrow(HomeDirectoryError);
  });

  it("rejects a native tool's ~ path when HOME is not absolute", async () => {
    vi.stubEnv("HOME", "relative-home");
    await expect(
      decide({
        events: [{ toolName: "read", input: { path: `~/${unprotectedFile}` } }],
      }),
    ).rejects.toThrow(HomeDirectoryError);
  });

  // A policy that failed to load is never treated as loaded: every later
  // call, unchanged file or not, loads it again and fails again.
  it("keeps failing calls after HOME stops being absolute", async () => {
    const config = (
      extra: ReadonlyArray<{ pattern: string; decision: "allow" }>,
    ) =>
      writeConfig({
        writePaths: [{ pattern: `${workspace}/**`, decision: "allow" }],
        readPaths: [{ pattern: "~/Documents/**", decision: "deny" }, ...extra],
      });
    config([]);
    const harness = createExtensionHarness({
      confirm: false,
      contextCwd: workspace,
    });
    await harness.start();
    vi.stubEnv("HOME", "");
    config([{ pattern: `${workspace}/unrelated.txt`, decision: "allow" }]);
    const read = { toolName: "read", input: { path: notes() } } as const;
    await expect(harness.observeDecision(read)).rejects.toThrow(
      HomeDirectoryError,
    );
    await expect(harness.observeDecision(read)).rejects.toThrow(
      HomeDirectoryError,
    );
  });

  // A broken file fails permissions closed before Guard adopts the
  // generic policy, whose subagent scope cannot load without a home.
  it("publishes a broken file's fail-closed state before loading", async () => {
    vi.stubEnv("PI_SUBAGENT_PERMISSIBLE_GLOBS", "~/Documents");
    const harness = createExtensionHarness({
      confirm: false,
      contextCwd: workspace,
    });
    await harness.start();
    vi.stubEnv("HOME", "");
    fs.writeFileSync(path.join(directory, "profiles.jsonc"), "{");
    await expect(
      harness.observeDecision({
        toolName: "read",
        input: { path: path.join(workspace, unprotectedFile) },
      }),
    ).rejects.toThrow(HomeDirectoryError);
    expect(harness.ui.setStatus).toHaveBeenLastCalledWith(
      "permissions",
      "invalid-permissions",
    );
  });

  // `/permissions explain` scores a `~/` rule that decides a subagent's
  // request as the gate ranks it, with `~` expanded.
  it("explains a subagent's ~/ deny with its ranked score", async () => {
    const protectedDeny = {
      pattern: "~/Documents/**",
      decision: "deny",
    } as const;
    vi.stubEnv("PI_SUBAGENT_PERMISSIBLE_GLOBS", "~/Documents");
    writeConfig({
      writePaths: [{ pattern: `${workspace}/**`, decision: "allow" }],
      protectedPathRules: [protectedDeny],
    });
    const harness = createExtensionHarness({
      confirm: false,
      contextCwd: workspace,
    });
    await harness.start();
    await harness.runCommand({
      name: "permissions",
      args: `explain write ${notes()}`,
    });
    const report = lastCallArgument({ mock: harness.ui.notify, index: 0 });
    if (typeof report !== "string")
      throw new Error("Expected /permissions explain to notify a report");
    const score = pathRuleSpecificity({
      rule: { pattern: expandHome({ value: protectedDeny.pattern }) },
    });
    expect(report).toContain(
      `Winner: [${protectedDeny.decision}] ${protectedDeny.pattern} (pathMatch=glob, segments=${score.literalSegments}, chars=${score.literalCharacters},`,
    );
  });

  it("an allow covers the path, its ~ spelling and a link to it", async () => {
    writeConfig({
      writePaths: [{ pattern: `${workspace}/**`, decision: "allow" }],
      readPaths: [{ pattern: "~/Documents/**", decision: "allow" }],
    });
    expect(await decide({ events: readsOfNotes() })).toEqual(
      readsOfNotes().map(() => "allow"),
    );
  });
});

// pnpm links each node_modules entry into its package store, which the
// dependency-cache rules protect. Reading installed code through
// node_modules is exempt from those rules, so it is decided like any read
// of the store: outside the workspace it asks, unless a rule allows it.
// Writing through it, or naming the store directly, is denied.
describe("dependencies linked into a package store", () => {
  // pnpm's store under the home directory, as pnpm lays it out.
  const store = () =>
    path.join(directory, "home", ".cache", "pnpm", "links", "react");
  const linked = () => path.join(workspace, "node_modules", "react");
  const storeFile = () => path.join(store(), "index.js");

  beforeEach(() => {
    fs.mkdirSync(store(), { recursive: true });
    fs.writeFileSync(storeFile(), "export {};\n");
    fs.mkdirSync(path.dirname(linked()));
    fs.symlinkSync(store(), linked());
  });

  it("asks for reads through node_modules and denies writes", async () => {
    expect(
      await observeReach({
        file: path.join(linked(), "index.js"),
        denyReason: dependencyCacheGuidance,
      }),
    ).toEqual({ ...outsideWorkspace, write: "deny", edit: "deny" });
  });

  it("allows reads through node_modules that a rule allows", async () => {
    writeConfig({
      writePaths: [{ pattern: `${workspace}/**`, decision: "allow" }],
      readPaths: [{ pattern: `${store()}/**`, decision: "allow" }],
    });
    expect(
      await observeReach({
        file: path.join(linked(), "index.js"),
        denyReason: dependencyCacheGuidance,
      }),
    ).toEqual({ ...allowed, write: "deny", edit: "deny" });
  });

  it("denies the store when named directly", async () => {
    expect(
      await observeReach({
        file: storeFile(),
        denyReason: dependencyCacheGuidance,
      }),
    ).toEqual(denied);
  });

  it("denies reads through a link outside node_modules", async () => {
    const vendored = path.join(workspace, "vendor");
    fs.symlinkSync(store(), vendored);
    expect(
      await observeReach({
        file: path.join(vendored, "index.js"),
        denyReason: dependencyCacheGuidance,
      }),
    ).toEqual(denied);
  });

  /** Decisions for each tool call on `harness`, in order. */
  async function decisions({
    events,
  }: {
    readonly events: ReadonlyArray<
      Parameters<
        ReturnType<typeof createExtensionHarness>["observeDecision"]
      >[0]
    >;
  }): Promise<Array<{ decision: Decision; reason?: string }>> {
    const harness = createExtensionHarness({
      confirm: false,
      contextCwd: workspace,
    });
    await harness.start();
    const observed = [];
    for (const event of events) {
      const { decision, result } = await harness.observeDecision(event);
      observed.push({ decision, reason: result?.reason });
    }
    return observed;
  }

  it("asks for the grep and find tools through node_modules", async () => {
    expect(
      (
        await decisions({
          events: [
            {
              toolName: "grep",
              input: { path: linked(), pattern: "export" },
            },
            { toolName: "find", input: { path: linked(), pattern: "*" } },
          ],
        })
      ).map(({ decision }) => decision),
    ).toEqual([outsideWorkspace.read, outsideWorkspace.read]);
  });

  it("denies a Bash write through the node_modules link", async () => {
    const [write] = await decisions({
      events: [
        {
          toolName: "bash",
          input: { command: `printf x > '${path.join(linked(), "index.js")}'` },
        },
      ],
    });
    expect(write?.decision).toBe("deny");
    expect(write?.reason).toContain(dependencyCacheGuidance);
  });

  // Known over-deny (plans/bash-read-operand-roles.md): Bash gates operands
  // of commands it does not prove to be readers as writes, and the
  // exemption is for read contexts only.
  it.each([
    (file: string) => `node '${file}'`,
    (file: string) => `rg export '${file}'`,
    (file: string) => `grep export '${file}'`,
    (file: string) => `diff '${file}' '${file}'`,
    (file: string) => `cp '${file}' copy.js`,
  ])(
    "still denies a Bash read the classifier treats as a write: %s",
    async (command) => {
      const [read] = await decisions({
        events: [
          {
            toolName: "bash",
            input: { command: command(path.join(linked(), "index.js")) },
          },
        ],
      });
      expect(read?.decision).toBe("deny");
      expect(read?.reason).toContain(dependencyCacheGuidance);
    },
  );

  it("declines the exemption for a shell read with ..", async () => {
    // The entry is decided on the normalized spelling; a `..` the kernel
    // applies after a link could leave it, so the store rules stay.
    const [read] = await decisions({
      events: [
        {
          toolName: "bash",
          input: {
            command: `cat '${[linked(), "..", path.basename(linked()), "index.js"].join(path.sep)}'`,
          },
        },
      ],
    });
    expect(read?.decision).toBe("deny");
    expect(read?.reason).toContain(dependencyCacheGuidance);
  });

  it("asks for a scoped package entry", async () => {
    const scopedStore = path.join(path.dirname(store()), "@types+node");
    fs.mkdirSync(scopedStore);
    fs.writeFileSync(path.join(scopedStore, "index.d.ts"), "export {};\n");
    fs.mkdirSync(path.join(workspace, "node_modules", "@types"));
    fs.symlinkSync(
      scopedStore,
      path.join(workspace, "node_modules", "@types", "node"),
    );
    expect(
      await observeReach({
        file: path.join(
          workspace,
          "node_modules",
          "@types",
          "node",
          "index.d.ts",
        ),
        denyReason: dependencyCacheGuidance,
      }),
    ).toEqual({ ...outsideWorkspace, write: "deny", edit: "deny" });
  });

  it.each([
    {
      label: "a link deeper than the node_modules entry",
      link: () => path.join(workspace, "node_modules", "tools", "cache"),
      target: () => store(),
      requested: () =>
        path.join(workspace, "node_modules", "tools", "cache", "index.js"),
    },
    {
      label: "a node_modules directory inside the store",
      link: () => path.join(workspace, "vendor"),
      target: () => path.dirname(store()),
      requested: () =>
        path.join(workspace, "vendor", "node_modules", "react", "index.js"),
    },
    {
      label: "another package-manager cache",
      link: () => path.join(workspace, "node_modules", "npmcache"),
      target: () => path.join(directory, "home", ".npm"),
      requested: () =>
        path.join(workspace, "node_modules", "npmcache", "_logs", "debug.log"),
    },
    {
      label: "a .. spelling that leaves node_modules",
      link: () => path.join(workspace, "vendor"),
      target: () => store(),
      requested: () =>
        `${path.join(workspace, "node_modules")}/../vendor/index.js`,
    },
  ])("denies reads through $label", async ({ link, target, requested }) => {
    // The store's own layout: links/<pkg>/node_modules/<pkg>.
    fs.mkdirSync(path.join(path.dirname(store()), "node_modules", "react"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(path.dirname(store()), "node_modules", "react", "index.js"),
      "export {};\n",
    );
    fs.mkdirSync(path.join(directory, "home", ".npm", "_logs"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(directory, "home", ".npm", "_logs", "debug.log"),
      "log\n",
    );
    fs.mkdirSync(path.dirname(link()), { recursive: true });
    fs.symlinkSync(target(), link());
    expect(
      await observeReach({
        file: requested(),
        denyReason: dependencyCacheGuidance,
      }),
    ).toEqual(denied);
  });

  it("keeps a profile's own rule with a store pattern", async () => {
    writeConfig({
      writePaths: [{ pattern: `${workspace}/**`, decision: "allow" }],
      protectedPathRules: [
        { pattern: pnpmStoreKernelWaiver[1], decision: "deny" },
      ],
    });
    const [read] = await decisions({
      events: [
        { toolName: "read", input: { path: path.join(linked(), "index.js") } },
      ],
    });
    expect(read?.decision).toBe("deny");
  });

  it("still denies a node_modules link to another protected target", async () => {
    fs.writeFileSync(path.join(workspace, ".env"), `${secretProbe}=1\n`);
    const envLink = path.join(workspace, "node_modules", "env");
    fs.symlinkSync(path.join(workspace, ".env"), envLink);
    expect(
      await observeReach({
        file: envLink,
        denyReason: protectedPathDefaultExplanation,
      }),
    ).toEqual(denied);
  });
});

// Ranking uses the pattern as written. A deny that resolving its prefix
// shortens must still outrank an allow it outranks as written.
it("ranks a resolved deny by its written pattern", async () => {
  const keys = path.join(directory, "x", "secret", "keys");
  fs.mkdirSync(keys, { recursive: true });
  fs.writeFileSync(path.join(keys, "id.pub"), "key\n");
  const longPrefix = path.join(directory, "a", "b", "c", "d");
  fs.mkdirSync(longPrefix, { recursive: true });
  fs.symlinkSync(path.join(directory, "x"), path.join(longPrefix, "e"));
  fs.symlinkSync(path.join(keys, "id.pub"), path.join(workspace, "pub.txt"));
  writeConfig({
    writePaths: [{ pattern: `${workspace}/**`, decision: "allow" }],
    protectedPathRules: [
      // Written with more literal segments than the allow; resolved, fewer.
      {
        pattern: `${path.join(longPrefix, "e", "secret")}/**`,
        decision: "deny",
      },
      { pattern: `${keys}/*.pub`, decision: "allow" },
    ],
  });
  expect(
    await observeReach({
      file: path.join(workspace, "pub.txt"),
      denyReason: protectedPathDefaultExplanation,
    }),
  ).toEqual(denied);
});

// A protected rule whose own pattern cannot be resolved is the profile's
// problem: Guard denies and names the rule, not the request.
describe("a protected rule that cannot be resolved", () => {
  const loopRule = () => path.join(directory, "loop-rule");
  beforeEach(() => {
    fs.symlinkSync("loop-rule", loopRule());
    fs.writeFileSync(path.join(workspace, unprotectedFile), "Readme.\n");
    writeConfig({
      writePaths: [{ pattern: `${workspace}/**`, decision: "allow" }],
      protectedPathRules: [{ pattern: `${loopRule()}/**`, decision: "deny" }],
    });
  });

  const ruleGuidance = () =>
    unresolvableRuleGuidance({
      rule: { pattern: `${loopRule()}/**` },
      error: resolutionErrorOf({ file: loopRule() }),
    });

  it("denies an unrelated request with the rule's guidance", async () => {
    expect(
      await observeReach({
        file: path.join(workspace, unprotectedFile),
        denyReason: ruleGuidance(),
      }),
    ).toEqual(denied);
  });

  it("reports the rule rather than the request when both fail", async () => {
    const file = path.join(workspace, "loop");
    fs.symlinkSync("loop", file);
    expect(await observeReach({ file, denyReason: ruleGuidance() })).toEqual(
      denied,
    );
  });

  // A search's exclusions place every rule under its root, so a search with
  // no path operand is denied too.
  it.each([
    { toolName: "bash", input: { command: `rg ${secretProbe}` } },
    { toolName: "grep", input: { pattern: secretProbe } },
  ] as const)(
    "denies a $toolName search with the rule's guidance",
    async (event) => {
      const harness = createExtensionHarness({
        confirm: false,
        contextCwd: workspace,
      });
      await harness.start();
      const { decision, result } = await harness.observeDecision(event);
      expect(decision).toBe("deny");
      expect(result?.reason).toContain(ruleGuidance());
    },
  );
});

// ripgrep matches a glob against each file's path as it reports it (the
// search root as spelled, joined with the file's place below it), so an
// absolute or `~` rule must be re-spelled under every root. These run Pi's
// own bash and grep tools on the input Guard rewrote, so ripgrep itself
// decides what the exclusions hide.
describe("ripgrep protected exclusions", () => {
  const code = () => path.join(directory, "home", "Code");
  const project = () => path.join(code(), "proj");
  const hiddenFile = "key.txt";
  const codeLink = "codelink";
  const protectedRule = {
    pattern: "~/Code/proj/private/**",
    decision: "deny",
  } as const;

  beforeEach(() => {
    fs.mkdirSync(path.join(project(), "private"), { recursive: true });
    fs.writeFileSync(path.join(project(), unprotectedFile), `${secretProbe}\n`);
    fs.writeFileSync(
      path.join(project(), "private", hiddenFile),
      `${secretProbe}\n`,
    );
    fs.symlinkSync(code(), path.join(workspace, codeLink));
    writeConfig({
      // Bash gates rg's operands as writes (see linkFollowingProtectedRules).
      writePaths: [
        { pattern: `${workspace}/**`, decision: "allow" },
        { pattern: `${code()}/**`, decision: "allow" },
      ],
      readPaths: [{ pattern: `${code()}/**`, decision: "allow" }],
      protectedPathRules: [protectedRule],
    });
  });

  async function startedHarness() {
    const harness = createExtensionHarness({
      confirm: false,
      contextCwd: workspace,
    });
    await harness.start();
    return harness;
  }

  /** The names of the files a tool's output lists, one path per line. */
  function listedNames({
    result,
  }: {
    readonly result: Awaited<
      ReturnType<ReturnType<typeof createBashTool>["execute"]>
    >;
  }): readonly string[] {
    return result.content
      .flatMap((part) => (part.type === "text" ? part.text.split("\n") : []))
      .map((line) => path.basename(line.split(":")[0]))
      .filter((name) => name !== "");
  }

  it.each([
    "cd ~/Code && rg -l SECRET",
    "cd ~/Code/proj && rg -l SECRET .",
    "rg -l SECRET ~/Code",
    "cd ~/Code && rg -l SECRET ~/Code/proj",
    "rg -l SECRET ../home/Code",
    `rg -l SECRET ${codeLink}`,
    `rg -l SECRET ${codeLink}/`,
    `rg -l SECRET ./${codeLink}`,
    `cd ${codeLink} && rg -l SECRET`,
    // Where options and the pattern end.
    `rg -l --regexp=SECRET ${codeLink}`,
    `rg --files ${codeLink}`,
    "rg -l SECRET -- ~/Code",
    "cd ~/Code && rg -l -- SECRET",
    "cd ~/Code && rg -l SECRET --",
    "rg -lA 3 SECRET ~/Code",
    "command rg -l SECRET ~/Code",
    // A caller's case-insensitive glob re-includes nothing.
    "cd ~/Code && rg -l --iglob='*' SECRET",
  ])("hides what a ~ deny protects from %s", async (command) => {
    const harness = await startedHarness();
    const input = { command: command.replaceAll("SECRET", secretProbe) };
    await harness.callToolWithoutPrompt({ toolName: "bash", input });
    const result = await createBashTool(workspace).execute("search", input);
    expect(listedNames({ result })).toEqual([unprotectedFile]);
  });

  it("hides it from rg searching the link's absolute spelling", async () => {
    const harness = await startedHarness();
    const input = {
      command: `rg -l ${secretProbe} ${path.join(workspace, codeLink)}`,
    };
    await harness.callToolWithoutPrompt({ toolName: "bash", input });
    const result = await createBashTool(workspace).execute("search", input);
    expect(listedNames({ result })).toEqual([unprotectedFile]);
  });

  it("hides it from rg --files", async () => {
    const harness = await startedHarness();
    const input = { command: "rg --files ~/Code" };
    await harness.callToolWithoutPrompt({ toolName: "bash", input });
    const result = await createBashTool(workspace).execute("search", input);
    expect(listedNames({ result })).toEqual([unprotectedFile]);
  });

  // The gate decides a rule on the spelled path as well as the reached one,
  // so a wildcard rule covers a link's spelling even where the link leads
  // somewhere the rule does not name.
  it("hides what a wildcard rule names through a link's spelling", async () => {
    const elsewhere = path.join(directory, "home", "Other");
    fs.mkdirSync(path.join(elsewhere, "private"), { recursive: true });
    fs.writeFileSync(path.join(elsewhere, unprotectedFile), `${secretProbe}\n`);
    fs.writeFileSync(
      path.join(elsewhere, "private", hiddenFile),
      `${secretProbe}\n`,
    );
    fs.symlinkSync(elsewhere, path.join(code(), "alias"));
    // The link's reached path is outside ~/Code; allow it too.
    writeConfig({
      writePaths: [
        { pattern: `${workspace}/**`, decision: "allow" },
        { pattern: `${code()}/**`, decision: "allow" },
        { pattern: `${elsewhere}/**`, decision: "allow" },
      ],
      readPaths: [
        { pattern: `${code()}/**`, decision: "allow" },
        { pattern: `${elsewhere}/**`, decision: "allow" },
      ],
      protectedPathRules: [
        { pattern: "~/Code/*/private/**", decision: "deny" },
      ],
    });
    const harness = await startedHarness();
    // A relative root, so only the derivation under its spelled directory
    // matches what rg reports.
    const input = { command: `rg -l ${secretProbe} ../home/Code/alias` };
    await harness.callToolWithoutPrompt({ toolName: "bash", input });
    const result = await createBashTool(workspace).execute("search", input);
    expect(listedNames({ result })).toEqual([unprotectedFile]);
  });

  it.each(["~/Code", codeLink])(
    "hides it from Pi's grep searching %s",
    async (searchPath) => {
      const harness = await startedHarness();
      const input: { pattern: string; path: string; glob?: string } = {
        pattern: secretProbe,
        path: searchPath,
      };
      await harness.callToolWithoutPrompt({ toolName: "grep", input });
      const result = await createGrepTool(workspace).execute("search", input);
      expect(listedNames({ result })).toEqual([unprotectedFile]);
    },
  );

  // `-A` takes `3`, so the next word is the pattern, not a search path.
  it("allows a search whose pattern is not spelled like a plain path", async () => {
    const harness = await startedHarness();
    const input = { command: `rg -A 3 'https://example' ~/Code` };
    await harness.callToolWithoutPrompt({ toolName: "bash", input });
  });

  it("asks for a search whose cwd is unknown", async () => {
    const harness = await startedHarness();
    expect(
      (
        await harness.observeDecision({
          toolName: "bash",
          input: { command: `cd ~/Code && true; rg -l ${secretProbe}` },
        })
      ).decision,
    ).toBe("ask");
  });

  it("denies a search root spelled with '..'", async () => {
    const harness = await startedHarness();
    const root = "~/Code/../Code";
    const { decision, result } = await harness.observeDecision({
      toolName: "bash",
      input: { command: `rg -l ${secretProbe} ${root}` },
    });
    expect(decision).toBe("deny");
    expect(result?.reason).toContain(
      searchRootSpellingReason({
        root,
        plain: path.posix.normalize(expandHome({ value: root })),
      }),
    );
  });

  it.each([".//", "proj//", "../Code/proj//", "~/Code//"])(
    "denies a search root with a repeated trailing '/': %s",
    async (root) => {
      const harness = await startedHarness();
      const { decision, result } = await harness.observeDecision({
        toolName: "bash",
        input: { command: `cd ~/Code && rg -l ${secretProbe} ${root}` },
      });
      expect(decision).toBe("deny");
      expect(result?.reason).toContain(
        searchRootSpellingReason({
          root,
          plain: path.posix
            .normalize(expandHome({ value: root }))
            .replace(/\/$/, ""),
        }),
      );
    },
  );

  // How rg reports paths under a root made later in the command is unknown.
  it.each([
    `ln -s ~/Code/proj made && rg -l SECRET made`,
    `mkdir made && rg -l SECRET made`,
  ])("denies searching a root that does not exist yet: %s", async (command) => {
    const harness = await startedHarness();
    const { decision, result } = await harness.observeDecision({
      toolName: "bash",
      input: { command: command.replaceAll("SECRET", secretProbe) },
    });
    expect(decision).toBe("deny");
    expect(result?.reason).toContain(missingSearchRootReason({ root: "made" }));
  });

  // A cd that would fail leaves rg where it was, not where Guard tracks it.
  it.each([
    { command: `cd ${codeLink}; cd missing; rg -l SECRET`, cwd: "missing" },
    {
      command: `cd ${codeLink}; cd proj/${unprotectedFile}; rg -l SECRET`,
      cwd: `proj/${unprotectedFile}`,
    },
  ])(
    "denies a search after a cd that fails: $command",
    async ({ command, cwd }) => {
      const harness = await startedHarness();
      const { decision, result } = await harness.observeDecision({
        toolName: "bash",
        input: { command: command.replaceAll("SECRET", secretProbe) },
      });
      expect(decision).toBe("deny");
      expect(result?.reason).toContain(
        searchCwdReason({ cwd: path.join(workspace, codeLink, cwd) }),
      );
    },
  );

  it.each([
    "pushd ~/Code && rg -l SECRET",
    "builtin cd ~/Code && rg -l SECRET",
    "command cd ~/Code && rg -l SECRET",
  ])(
    "asks for a search after a cd Guard does not follow: %s",
    async (command) => {
      const harness = await startedHarness();
      expect(
        (
          await harness.observeDecision({
            toolName: "bash",
            input: { command: command.replaceAll("SECRET", secretProbe) },
          })
        ).decision,
      ).toBe("ask");
    },
  );

  it("asks for a relative read after a cd Guard does not follow", async () => {
    const harness = await startedHarness();
    expect(
      (
        await harness.observeDecision({
          toolName: "bash",
          input: {
            command: `builtin cd ~/Code && cat proj/private/${hiddenFile}`,
          },
        })
      ).decision,
    ).toBe("ask");
  });

  // A word before `--` known only once expanded may move where options end.
  it("denies an rg call whose options end after an expansion", async () => {
    const harness = await startedHarness();
    const command = `rg -l "$FLAG" -- ${secretProbe} ~/Code`;
    const { decision, result } = await harness.observeDecision({
      toolName: "bash",
      input: { command },
    });
    expect(decision).toBe("deny");
    expect(result?.reason).toContain(unclearOptionsEndReason({ command }));
  });

  // `--` there is -e's pattern, not the end of options.
  it("keeps exclusions as options when -e takes '--'", async () => {
    fs.writeFileSync(path.join(project(), "dash.txt"), "--\n");
    fs.writeFileSync(path.join(project(), "private", "dash.txt"), "--\n");
    const harness = await startedHarness();
    const input = { command: "rg -l -e -- ~/Code" };
    await harness.callToolWithoutPrompt({ toolName: "bash", input });
    const result = await createBashTool(workspace).execute("search", input);
    expect(listedNames({ result })).toEqual(["dash.txt"]);
  });

  // ripgrep's glob syntax in a path is escaped, so it names only itself.
  it.each([
    { name: "[slug]", search: (root: string) => `rg -l SECRET '${root}'` },
    { name: "a,b", search: (root: string) => `rg -l SECRET '${root}'` },
  ])("hides it under a root named $name", async ({ name, search }) => {
    const root = path.join(code(), name);
    fs.mkdirSync(path.join(root, "private"), { recursive: true });
    fs.writeFileSync(path.join(root, unprotectedFile), `${secretProbe}\n`);
    fs.writeFileSync(
      path.join(root, "private", hiddenFile),
      `${secretProbe}\n`,
    );
    writeConfig({
      writePaths: [
        { pattern: `${workspace}/**`, decision: "allow" },
        { pattern: `${code()}/**`, decision: "allow" },
      ],
      readPaths: [{ pattern: `${code()}/**`, decision: "allow" }],
      protectedPathRules: [
        { pattern: "~/Code/*/private/**", decision: "deny" },
      ],
    });
    const harness = await startedHarness();
    const input = {
      command: search(`../home/Code/${name}`).replaceAll("SECRET", secretProbe),
    };
    await harness.callToolWithoutPrompt({ toolName: "bash", input });
    const result = await createBashTool(workspace).execute("search", input);
    expect(listedNames({ result })).toEqual([unprotectedFile]);
    const grepInput: { pattern: string; path: string; glob?: string } = {
      pattern: secretProbe,
      path: `../home/Code/${name}`,
    };
    await harness.callToolWithoutPrompt({ toolName: "grep", input: grepInput });
    const grepped = await createGrepTool(workspace).execute(
      "search",
      grepInput,
    );
    expect(listedNames({ result: grepped })).toEqual([unprotectedFile]);
  });

  // A `~name` root is asked for; the other roots keep their exclusions.
  it("hides it beside a root naming another user's home", async () => {
    const harness = createExtensionHarness({
      confirm: true,
      contextCwd: workspace,
    });
    await harness.start();
    const input = { command: `rg -l ${secretProbe} ~root/missing ${codeLink}` };
    expect(await harness.callTool({ toolName: "bash", input })).toBeUndefined();
    // rg also reports the missing root, so only the found files are checked.
    const result = await createBashTool(workspace).execute("search", input);
    expect(listedNames({ result })).toContain(unprotectedFile);
    expect(listedNames({ result })).not.toContain(hiddenFile);
  });

  it("hides it after a bare cd, which goes home", async () => {
    writeConfig({
      writePaths: [
        { pattern: `${workspace}/**`, decision: "allow" },
        { pattern: `${path.join(directory, "home")}/**`, decision: "allow" },
      ],
      readPaths: [
        { pattern: `${path.join(directory, "home")}/**`, decision: "allow" },
      ],
      protectedPathRules: [protectedRule],
    });
    const harness = await startedHarness();
    const input = {
      command: `cd ~/Code/proj && cd && rg -l ${secretProbe} Code`,
    };
    await harness.callToolWithoutPrompt({ toolName: "bash", input });
    const result = await createBashTool(workspace).execute("search", input);
    expect(listedNames({ result })).toEqual([unprotectedFile]);
  });

  // A pattern file is read, not searched: a missing one is rg's error.
  it.each(["-", "missing-patterns.txt"])(
    "allows a search reading its patterns from %s",
    async (patterns) => {
      const harness = await startedHarness();
      const { decision } = await harness.observeDecision({
        toolName: "bash",
        input: { command: `rg -l -f ${patterns} ~/Code` },
      });
      expect(decision).toBe("allow");
    },
  );

  // The gate matches a rule's brackets literally; so must the glob.
  it("hides what a rule with glob characters in its name protects", async () => {
    const bracketed = path.join(code(), "p[1]");
    fs.mkdirSync(path.join(bracketed, "private"), { recursive: true });
    fs.writeFileSync(path.join(bracketed, unprotectedFile), `${secretProbe}\n`);
    fs.writeFileSync(
      path.join(bracketed, "private", hiddenFile),
      `${secretProbe}\n`,
    );
    fs.mkdirSync(path.join(code(), "p1", "private"), { recursive: true });
    fs.writeFileSync(
      path.join(code(), "p1", "private", unprotectedFile),
      `${secretProbe}\n`,
    );
    writeConfig({
      writePaths: [
        { pattern: `${workspace}/**`, decision: "allow" },
        { pattern: `${code()}/**`, decision: "allow" },
      ],
      readPaths: [{ pattern: `${code()}/**`, decision: "allow" }],
      protectedPathRules: [
        { pattern: "~/Code/p[1]/private/**", decision: "deny" },
      ],
    });
    const harness = await startedHarness();
    const input = { command: `cd ~/Code && rg -l ${secretProbe}` };
    await harness.callToolWithoutPrompt({ toolName: "bash", input });
    const result = await createBashTool(workspace).execute("search", input);
    // Only p[1]/private is protected: p1/private, which the brackets would
    // match as a character class, stays listed.
    const listed = result.content.flatMap((part) =>
      part.type === "text" ? part.text.split("\n") : [],
    );
    expect(listed).toContain(path.join("p1", "private", unprotectedFile));
    expect(listed).toContain(path.join("p[1]", unprotectedFile));
    expect(listed).not.toContain(path.join("p[1]", "private", hiddenFile));
  });

  // `/permissions explain` shows the search as the gate would run it.
  it("explains a search with the exclusions the gate adds", async () => {
    writeConfig({
      writePaths: [{ pattern: `${workspace}/**`, decision: "allow" }],
      protectedPathRules: [{ pattern: "private/**", decision: "deny" }],
    });
    const harness = await startedHarness();
    await harness.runCommand({
      name: "permissions",
      args: `explain bash rg -l ${secretProbe}`,
    });
    expect(lastCallArgument({ mock: harness.ui.notify, index: 0 })).toContain(
      "--iglob '!private/**'",
    );
  });

  it("explains a search the gate refuses as a deny", async () => {
    const harness = await startedHarness();
    await harness.runCommand({
      name: "permissions",
      args: `explain bash rg -l ${secretProbe} made`,
    });
    const report = lastCallArgument({ mock: harness.ui.notify, index: 0 });
    expect(report).toContain("Decision: deny");
    expect(report).toContain(missingSearchRootReason({ root: "made" }));
  });

  // The Bash gate anchors relative rules at the session's cwd.
  it("hides what a relative deny protects under the session cwd", async () => {
    fs.mkdirSync(path.join(workspace, "private"));
    fs.writeFileSync(path.join(workspace, unprotectedFile), `${secretProbe}\n`);
    fs.writeFileSync(
      path.join(workspace, "private", hiddenFile),
      `${secretProbe}\n`,
    );
    writeConfig({
      writePaths: [{ pattern: `${workspace}/**`, decision: "allow" }],
      protectedPathRules: [{ pattern: "private/**", decision: "deny" }],
    });
    const harness = await startedHarness();
    const input = { command: `rg -l ${secretProbe}` };
    await harness.callToolWithoutPrompt({ toolName: "bash", input });
    const result = await createBashTool(workspace).execute("search", input);
    expect(listedNames({ result })).toEqual([unprotectedFile]);
  });

  // Pi drops the slash, so its lookup stops at the link itself.
  it("denies a dangling ~ link named with a trailing slash", async () => {
    const home = path.join(directory, "home");
    fs.symlinkSync(
      path.join(project(), "private", "absent"),
      path.join(home, straightName),
    );
    fs.symlinkSync(project(), path.join(home, curlyName));
    const harness = await startedHarness();
    expect(
      (
        await harness.observeDecision({
          toolName: "ls",
          input: { path: `~/${straightName}/` },
        })
      ).decision,
    ).toBe("deny");
  });

  it("explains a read by the entry another spelling finds", async () => {
    fs.symlinkSync(
      path.join(project(), "private", hiddenFile),
      path.join(workspace, curlyName),
    );
    const harness = await startedHarness();
    await harness.runCommand({
      name: "permissions",
      args: `explain read ${straightName}`,
    });
    const report = lastCallArgument({ mock: harness.ui.notify, index: 0 });
    expect(report).toContain("Decision: deny");
    expect(report).toContain(protectedRule.pattern);
  });

  it("denies a subagent an edit another spelling takes out of its scope", async () => {
    fs.symlinkSync(
      path.join(project(), unprotectedFile),
      path.join(workspace, curlyName),
    );
    vi.stubEnv("PI_SUBAGENT_PERMISSIBLE_GLOBS", `${workspace}/**`);
    const harness = await startedHarness();
    const { decision, result } = await harness.observeDecision({
      toolName: "edit",
      input: { path: straightName, edits: [] },
    });
    expect(decision).toBe("deny");
    expect(result?.reason).toContain("PI_SUBAGENT_PERMISSIBLE_GLOBS");
  });

  // One saved rule could not answer for both, so it would ask again.
  it("shows every lookalike that asks, without offering Save", async () => {
    const names = [straightName, curlyName].map((name) =>
      path.join(workspace, name),
    );
    for (const name of names) fs.writeFileSync(name, "");
    writeConfig({
      writePaths: [{ pattern: `${workspace}/**`, decision: "allow" }],
      readPaths: names.map((pattern) => ({ pattern, decision: "ask" })),
    });
    const harness = createExtensionHarness({
      contextCwd: workspace,
      interactiveUi: true,
    });
    await harness.start();
    const pending = harness.callTool({
      toolName: "read",
      input: { path: straightName },
    });
    const picker = await harness.ui.waitForPermissionChoice();
    const rendered = picker.render().join("\n");
    const [, allowOnce, save] = askPermissionChoices;
    picker.choose(allowOnce);
    expect(await pending).toBeUndefined();
    expect(rendered).toContain(straightName);
    expect(rendered).toContain(curlyName);
    expect(rendered.indexOf(straightName)).toBeLessThan(
      rendered.indexOf(curlyName),
    );
    expect(rendered).not.toContain(save);
    expect(
      readDecisionLog({ now: new Date(), days: 1 }).records.map(
        ({ request }) => request,
      ),
    ).toContain(names.join(", "));
  });

  it("explains a grep whose path names two entries as refused", async () => {
    const roots = [straightName, curlyName].map((name) =>
      path.join(workspace, name),
    );
    for (const root of roots) fs.mkdirSync(root);
    const harness = await startedHarness();
    await harness.runCommand({
      name: "permissions",
      args: `explain grep ${straightName}`,
    });
    const report = lastCallArgument({ mock: harness.ui.notify, index: 0 });
    expect(report).toContain("Decision: deny");
    expect(report).toContain(ambiguousGrepRootReason({ roots }));
  });

  it("decides every root of a grep that needs no exclusions", async () => {
    const [straight, curly] = [straightName, curlyName].map((name) =>
      path.join(workspace, name),
    );
    for (const root of [straight, curly]) fs.mkdirSync(root);
    writeConfig({
      defaultProtectedPaths: false,
      writePaths: [{ pattern: `${workspace}/**`, decision: "allow" }],
      readPaths: [{ pattern: curly, decision: "deny" }],
    });
    const harness = await startedHarness();
    const { decision, result } = await harness.observeDecision({
      toolName: "grep",
      input: { pattern: secretProbe, path: straightName },
    });
    expect(decision).toBe("deny");
    expect(result?.reason).toContain(
      denialReasons.pathPolicy({
        toolName: "grep",
        displayedPath: displayPath(curly, process.cwd()),
      }),
    );
  });

  // Pi searches the directory the spelling names, so exclusions are placed there.
  it.each([
    { named: "@code", spelled: "@code" },
    { named: `${curlyName} code`, spelled: `${straightName} code` },
  ])("hides it from Pi's grep of $spelled", async ({ named, spelled }) => {
    fs.symlinkSync(code(), path.join(workspace, named));
    const harness = await startedHarness();
    const input: { pattern: string; path: string; glob?: string } = {
      pattern: secretProbe,
      path: spelled,
    };
    await harness.callToolWithoutPrompt({ toolName: "grep", input });
    const result = await createGrepTool(workspace).execute("search", input);
    expect(listedNames({ result })).toEqual([unprotectedFile]);
  });

  it.each([
    () => `~/Code/proj/private/${hiddenFile}`,
    () => pathToFileURL(path.join(project(), "private", hiddenFile)).href,
  ])("denies Pi's read of a path it opens elsewhere: %s", async (spelled) => {
    const harness = await startedHarness();
    expect(
      (
        await harness.observeDecision({
          toolName: "read",
          input: { path: spelled() },
        })
      ).decision,
    ).toBe("deny");
  });
});
