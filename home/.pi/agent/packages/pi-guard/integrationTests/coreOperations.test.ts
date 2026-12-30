import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createPowerShellToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import {
  decideCustomToolCall,
  emptyPathPolicyState,
  operationKinds,
  parseOperation,
  type Operation,
} from "../modules/core.lib";
import { policyConfig } from "../modules/policy";
import { builtInToolNames } from "../modules/policyHelpers";
import {
  MissingToolArgumentError,
  piNativeToolOperations,
  piToolOperation,
  requiredNativeArguments,
} from "../modules/piToolOperations";
import { thrownBy } from "./support/thrownBy";

// Phase 3 step 1: normalized operation contracts and Pi's mapping onto them.
// Inputs are checked against the SDK's own tool schemas, so a fixture here
// is one Pi would actually deliver.
const sdkTools = {
  bash: createBashToolDefinition,
  read: createReadToolDefinition,
  edit: createEditToolDefinition,
  write: createWriteToolDefinition,
  grep: createGrepToolDefinition,
  find: createFindToolDefinition,
  ls: createLsToolDefinition,
  powershell: createPowerShellToolDefinition,
} as const;

function sdkInput({
  toolName,
  input,
}: {
  readonly toolName: keyof typeof sdkTools;
  readonly input: Record<string, unknown>;
}): Record<string, unknown> {
  const { parameters } = sdkTools[toolName](process.cwd());
  if (!Value.Check(parameters, input))
    throw new Error(`Fixture is not a valid SDK ${toolName} input`);
  return input;
}

const workspaceFile = "src/index.ts";
const nativeCases: ReadonlyArray<{
  readonly toolName: keyof typeof piNativeToolOperations;
  readonly input: Record<string, unknown>;
  readonly operation: Operation;
}> = [
  {
    toolName: "bash",
    input: { command: "git status" },
    operation: { kind: "shell", command: "git status" },
  },
  {
    toolName: "read",
    input: { path: workspaceFile },
    operation: { kind: "path", context: "read", path: workspaceFile },
  },
  {
    toolName: "edit",
    input: {
      path: workspaceFile,
      edits: [{ oldText: "a", newText: "b" }],
    },
    operation: { kind: "path", context: "edit", path: workspaceFile },
  },
  {
    toolName: "write",
    input: { path: workspaceFile, content: "x" },
    operation: { kind: "path", context: "write", path: workspaceFile },
  },
  {
    toolName: "grep",
    input: { pattern: "TODO", path: "src" },
    operation: { kind: "search", path: "src" },
  },
  {
    toolName: "find",
    input: { pattern: "*.ts", path: "src" },
    operation: { kind: "path", context: "find", path: "src" },
  },
  {
    toolName: "ls",
    input: { path: "src" },
    operation: { kind: "path", context: "ls", path: "src" },
  },
];

describe("normalized operation contracts", () => {
  it("covers every operation kind the plan names", () => {
    expect([...operationKinds].sort()).toEqual(
      [
        "childLaunch",
        "componentLoad",
        "customTool",
        "networkFetch",
        "path",
        "search",
        "shell",
      ].sort(),
    );
  });

  it.each([
    { kind: "shell" },
    { kind: "path", context: "bash", path: "x" },
    { kind: "search", path: "x", glob: "*" },
    { kind: "networkFetch", url: "" },
    { kind: "customTool", toolName: "", input: {} },
    { kind: "childLaunch", harness: "other", argv: [] },
    { kind: "componentLoad", component: "mcpServer", name: "x" },
    { kind: "unknown" },
  ])("rejects a malformed operation: %j", (unverifiedOperation) => {
    expect(() => parseOperation({ unverifiedOperation })).toThrow(
      /Invalid Guard operation/,
    );
  });

  it("accepts each harness-independent kind Pi does not produce", () => {
    for (const unverifiedOperation of [
      { kind: "networkFetch", url: "https://example.com" },
      { kind: "childLaunch", harness: "claude", argv: ["claude", "-p", "x"] },
      {
        kind: "componentLoad",
        component: "extension",
        name: "subagents",
        contentHash: "sha256:abc",
      },
    ])
      expect(parseOperation({ unverifiedOperation })).toEqual(
        unverifiedOperation,
      );
  });
});

describe("Pi's mapping onto operations", () => {
  it("maps exactly the tools that have their own policy shape", () => {
    expect(Object.keys(piNativeToolOperations).sort()).toEqual(
      [...builtInToolNames].sort(),
    );
  });

  it.each(nativeCases)(
    "maps $toolName to its operation",
    ({ toolName, input, operation }) => {
      expect(
        piToolOperation({
          toolName,
          input: sdkInput({ toolName, input }),
          owner: "guard",
        }),
      ).toEqual(operation);
    },
  );

  it.each([
    { toolName: "grep", input: { pattern: "TODO" } },
    { toolName: "find", input: { pattern: "*.ts" } },
    { toolName: "ls", input: {} },
  ] as const)(
    "roots $toolName at the working directory when it omits a path",
    ({ toolName, input }) => {
      expect(
        piToolOperation({
          toolName,
          input: sdkInput({ toolName, input }),
          owner: "guard",
        }),
      ).toMatchObject({ path: "." });
    },
  );

  // Pi validates native arguments first, so a call without the argument it
  // is decided by is a broken caller; deciding it on the working directory
  // or an empty command would decide something the tool never asked for.
  const nonStringArguments = Object.fromEntries(
    Object.values(requiredNativeArguments).map((argument) => [argument, 1]),
  );
  it.each(
    Object.keys(requiredNativeArguments).flatMap((toolName) =>
      [{}, nonStringArguments, null].map((input) => ({
        toolName,
        input,
      })),
    ),
  )(
    "refuses $toolName without its deciding argument: $input",
    ({ toolName, input }) => {
      const thrown = thrownBy({
        run: () => piToolOperation({ toolName, input, owner: "guard" }),
      });
      expect(thrown).toBeInstanceOf(MissingToolArgumentError);
      expect(thrown).toMatchObject({ toolName });
    },
  );

  it("maps Pi's unmapped native powershell tool to a custom tool (D15)", () => {
    const input = sdkInput({
      toolName: "powershell",
      input: { command: "Get-ChildItem" },
    });
    expect(
      piToolOperation({ toolName: "powershell", input, owner: "guard" }),
    ).toEqual({ kind: "customTool", toolName: "powershell", input });
  });

  it("maps an extension tool to a custom tool with its untrusted input", () => {
    const input = { url: "https://example.com", nested: { a: [1] } };
    expect(
      piToolOperation({ toolName: "webfetch", input, owner: "guard" }),
    ).toEqual({ kind: "customTool", toolName: "webfetch", input });
  });

  // P5 shape: a governed name another extension owns is a custom tool. Pi's
  // gate passes `guard` for every tool until Phase 4 adopts P5.
  it.each(nativeCases)(
    "maps $toolName owned by another extension to a custom tool",
    ({ toolName, input }) => {
      expect(piToolOperation({ toolName, input, owner: "other" })).toEqual({
        kind: "customTool",
        toolName,
        input,
      });
    },
  );

  // A reserved name holds Bash or path rules, never custom-tool rules, so a
  // foreign-owned one is decided only by implicit ASK, never by those rules.
  it.each(
    nativeCases.flatMap((nativeCase) =>
      (["ask", "deny"] as const).map((implicitAskDecision) => ({
        ...nativeCase,
        implicitAskDecision,
      })),
    ),
  )(
    "decides a foreign-owned $toolName by implicit ASK ($implicitAskDecision)",
    ({ toolName, input, implicitAskDecision }) => {
      const operation = piToolOperation({ toolName, input, owner: "other" });
      if (operation.kind !== "customTool")
        throw new Error(`${toolName} owned elsewhere is not a custom tool`);
      const profile = policyConfig.profiles["builtin:default"];
      if (profile === undefined) throw new Error("builtin:default is missing");
      // Without path annotations, no path is decided: nothing needs loading.
      const decided = decideCustomToolCall({
        pathState: emptyPathPolicyState(),
        toolName: operation.toolName,
        input: operation.input,
        policy: profile.policy,
        implicitAskDecision,
        cwd: process.cwd(),
        startupCwd: process.cwd(),
      });
      expect(decided.kind).toBe(implicitAskDecision);
      if (decided.kind === "ask") expect(decided.rule).toBeUndefined();
    },
  );
});
