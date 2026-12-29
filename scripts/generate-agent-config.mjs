#!/usr/bin/env node
// Renders agent-specific config from the shared sources in home/.agents.
//
//   home/.agents/skills/<name>    -> home/.claude/skills/<name> (relative symlink)
//   home/.agents/snippets/<id>.md -> home/.claude/skills/<id>/SKILL.md (manual-only /<id> wrapper)
//   home/.agents/agents/<name>.md -> home/.claude/agents/<name>.md
//                                 -> home/.pi/agent/packages/pi-guard-subagents/agents/<name>.md
//   home/.agents/model-profiles.json (default profile) -> xdg/opencode/opencode.jsonc "model"
//
// Only entries recorded in the generated ownership manifest are owned; siblings may be
// synchronized externally. Run --check to detect stale owned output.
// Repeat --skill <name> to generate/check only those shared skill links,
// preserving unrelated outputs (including externally synced resources).
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  loadSnippets,
  parseFrontmatter,
} from "../home/.claude/hooks/snippets.mjs";
import {
  MODEL_PROFILES_FILE,
  SUBAGENT_TIERS,
  readModelProfiles,
  requireProfile,
} from "../home/.pi/agent/packages/pi-guard-subagents/extensions/model-profiles.ts";

const REPO_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const SHARED_DIR = join(REPO_DIR, "home/.agents");
const CLAUDE_SKILLS_DIR = join(REPO_DIR, "home/.claude/skills");
const CLAUDE_AGENTS_DIR = join(REPO_DIR, "home/.claude/agents");
const PI_AGENTS_DIR = join(
  REPO_DIR,
  "home/.pi/agent/packages/pi-guard-subagents/agents",
);
const OWNERSHIP_PATH = join(
  REPO_DIR,
  "scripts/generated-agent-config-ownership.json",
);
const OUTPUT_ROOTS = [CLAUDE_SKILLS_DIR, CLAUDE_AGENTS_DIR, PI_AGENTS_DIR];
const MODEL_PROFILES_PATH = join(SHARED_DIR, MODEL_PROFILES_FILE);
// Patched in place: only the root "model" value is generated.
const OPENCODE_CONFIG_PATH = join(REPO_DIR, "xdg/opencode/opencode.jsonc");

// Persist portable repository paths even when native filesystem paths use \\.
function repositoryPath({ path }) {
  return relative(REPO_DIR, path).split(sep).join("/");
}

function readOwnership() {
  const stat = lstatSync(OWNERSHIP_PATH, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isFile())
    throw new Error(
      `Generated ownership manifest must be a regular file: ${OWNERSHIP_PATH}`,
    );
  const paths = JSON.parse(readFileSync(OWNERSHIP_PATH, "utf8"));
  if (
    !Array.isArray(paths) ||
    paths.some((path) => {
      if (typeof path !== "string") return true;
      return !OUTPUT_ROOTS.some((root) => {
        const prefix = `${repositoryPath({ path: root })}/`;
        if (!path.startsWith(prefix)) return false;
        const name = path.slice(prefix.length);
        return root === CLAUDE_SKILLS_DIR
          ? /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)
          : /^[a-z0-9]+(?:-[a-z0-9]+)*\.md$/.test(name);
      });
    }) ||
    new Set(paths).size !== paths.length
  ) {
    throw new Error(`Invalid generated ownership manifest: ${OWNERSHIP_PATH}`);
  }
  return paths.map((path) => join(REPO_DIR, path));
}

// Shared prompts select a model tier. Pi resolves it at launch through the
// process's active model profile; Claude has no per-process selection.
// Opus is pinned because the stable Claude CLI's `opus` alias still lags.
const CLAUDE_MODELS = { default: "claude-opus-5-6", fast: "haiku", review: "claude-opus-5-6" };
if (
  Object.keys(CLAUDE_MODELS).length !== SUBAGENT_TIERS.length ||
  !SUBAGENT_TIERS.every((tier) => Object.hasOwn(CLAUDE_MODELS, tier))
)
  throw new Error(
    `CLAUDE_MODELS must map exactly the subagent tiers: ${SUBAGENT_TIERS.join(", ")}`,
  );
// Shared agent `tools` use Pi's tool names.
const CLAUDE_TOOLS = {
  read: "Read",
  grep: "Grep",
  find: "Glob",
  ls: "Glob",
  bash: "Bash",
};
const AGENT_FIELDS = new Set([
  "name",
  "description",
  "tools",
  "tier",
  "profile",
]);

function frontmatter({ fields }) {
  return [
    "---",
    ...Object.entries(fields)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${k}: ${v}`),
    "---",
    "",
  ].join("\n");
}

// Pi-only fixed models; keep the shared worker prompt, tools and guard profile.
const PI_WORKERS = {
  "worker-opus": "claude-bridge/claude-opus-5-6",
  "worker-sol": "openai/gpt-*-sol",
};

function renderAgent({ file }) {
  const { meta, body } = parseFrontmatter(
    file,
    readFileSync(join(SHARED_DIR, "agents", file), "utf8"),
  );
  for (const key of Object.keys(meta))
    if (!AGENT_FIELDS.has(key))
      throw new Error(`${file}: unknown field ${key}`);
  if (meta.name !== file.slice(0, -".md".length))
    throw new Error(`${file}: name must match the file name`);
  if (!meta.description) throw new Error(`${file}: missing description`);
  if (!SUBAGENT_TIERS.includes(meta.tier))
    throw new Error(`${file}: tier must be one of ${SUBAGENT_TIERS.join(", ")}`);
  const tools = meta.tools?.split(",").map((t) => t.trim());
  const claudeTools = tools?.map((t) => {
    if (!CLAUDE_TOOLS[t])
      throw new Error(`${file}: no Claude mapping for tool ${t}`);
    return CLAUDE_TOOLS[t];
  });
  function piAgent({ name, model }) {
    return (
      frontmatter({
        fields: {
          name,
          description: meta.description,
          tools: tools?.join(", "),
          tier: model ? undefined : meta.tier,
          model,
          profile: meta.profile,
        },
      }) + body
    );
  }
  return {
    pi: piAgent({ name: meta.name }),
    piWorkers: meta.name === "worker"
      ? Object.entries(PI_WORKERS).map(([name, model]) => [
          `${name}.md`, piAgent({ name, model }),
        ])
      : [],
    claude:
      frontmatter({
        fields: {
          name: meta.name,
          description: meta.description,
          tools: claudeTools && [...new Set(claudeTools)].join(", "),
          model: CLAUDE_MODELS[meta.tier],
        },
      }) + body,
  };
}

function expectedOutputs({ skillNames }) {
  const outputs = new Map();
  const skills = readdirSync(join(SHARED_DIR, "skills")).filter((name) =>
    existsSync(join(SHARED_DIR, "skills", name, "SKILL.md")),
  );
  for (const name of skillNames) {
    if (!skills.includes(name))
      throw new Error(`Unknown shared skill: ${name}`);
  }
  const snippets = loadSnippets(join(SHARED_DIR, "snippets"));
  for (const snippet of snippets) {
    if (skills.includes(snippet.id))
      throw new Error(
        `snippet ${snippet.id} collides with the shared skill of the same name`,
      );
  }
  for (const name of skillNames.length ? skillNames : skills) {
    const path = join(CLAUDE_SKILLS_DIR, name);
    outputs.set(path, {
      symlink: relative(CLAUDE_SKILLS_DIR, join(SHARED_DIR, "skills", name)),
    });
  }
  if (skillNames.length) return outputs;
  for (const snippet of snippets) {
    const description = `Snippet (${snippet.placement}): ${snippet.description || snippet.name}`;
    outputs.set(join(CLAUDE_SKILLS_DIR, snippet.id, "SKILL.md"), {
      content:
        frontmatter({
          fields: {
            name: snippet.id,
            description: JSON.stringify(description),
            "disable-model-invocation": true,
          },
        }) + `\n${snippet.body}\n`,
    });
  }
  for (const file of readdirSync(join(SHARED_DIR, "agents")).filter((f) =>
    f.endsWith(".md"),
  )) {
    const rendered = renderAgent({ file });
    outputs.set(join(PI_AGENTS_DIR, file), { content: rendered.pi });
    for (const [worker, content] of rendered.piWorkers) {
      outputs.set(join(PI_AGENTS_DIR, worker), { content });
    }
    outputs.set(join(CLAUDE_AGENTS_DIR, file), { content: rendered.claude });
  }
  return outputs;
}

/** The end offset of the JSON string literal that starts at `start`. */
function stringEnd({ text, start, source }) {
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === '"') return i + 1;
    else if (text[i] === "\n") break;
  }
  throw new Error(`${source}: unterminated string`);
}

/**
 * The same document as strict JSON with comments and trailing commas replaced
 * by spaces. `plain` holds UTF-16 code units, so every offset still points at
 * the same code unit of the original.
 */
function blankJsonc({ text, source }) {
  const plain = [];
  let lastSignificant = -1;
  // The significant character before `lastSignificant`, to tell a trailing
  // comma after a member from an empty one such as `[,]`.
  let priorSignificant = -1;
  const significant = ({ at }) => {
    priorSignificant = lastSignificant;
    lastSignificant = at;
  };
  for (let i = 0; i < text.length; ) {
    const char = text[i];
    if (char === '"') {
      const end = stringEnd({ text, start: i, source });
      plain.push(...text.slice(i, end).split(""));
      significant({ at: end - 1 });
      i = end;
    } else if (char === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
      const line = text[i + 1] === "/";
      const close = line ? text.indexOf("\n", i) : text.indexOf("*/", i + 2);
      if (!line && close === -1)
        throw new Error(`${source}: unterminated block comment`);
      const end = close === -1 ? text.length : line ? close : close + 2;
      // Blank the comment but keep its line breaks; adjacent tokens stay separated.
      plain.push(...text.slice(i, end).replace(/[^\r\n]/g, " ").split(""));
      i = end;
    } else {
      if (
        (char === "}" || char === "]") &&
        plain[lastSignificant] === "," &&
        priorSignificant !== -1 &&
        !"{[,:".includes(plain[priorSignificant])
      )
        plain[lastSignificant] = " ";
      plain.push(char);
      if (!/\s/.test(char)) significant({ at: plain.length - 1 });
      i++;
    }
  }
  return plain.join("");
}

/**
 * Offsets of every root-level `key` value in a JSONC object document. The whole
 * document must be valid JSONC, and each occurrence of the key must hold a string.
 */
function rootStringValues({ text, key, source }) {
  const plain = blankJsonc({ text, source });
  let root;
  try {
    root = JSON.parse(plain);
  } catch (error) {
    throw new Error(`${source}: invalid JSONC (${String(error)})`);
  }
  if (typeof root !== "object" || root === null || Array.isArray(root))
    throw new Error(`${source}: expected a JSONC object`);
  const spans = [];
  let depth = 0;
  let expectKey = false;
  for (let i = 0; i < plain.length; i++) {
    const char = plain[i];
    if (char === '"') {
      const end = stringEnd({ text: plain, start: i, source });
      if (depth === 1 && expectKey) {
        expectKey = false;
        if (JSON.parse(plain.slice(i, end)) === key) {
          let value = end;
          while (/[\s:]/.test(plain[value])) value++;
          if (plain[value] !== '"')
            throw new Error(`${source}: root "${key}" must be a string`);
          spans.push({
            start: value,
            end: stringEnd({ text: plain, start: value, source }),
          });
        }
      }
      i = end - 1;
    } else if (char === "{" || char === "[") {
      depth++;
      expectKey = depth === 1;
    } else if (char === "}" || char === "]") depth--;
    else if (char === "," && depth === 1) expectKey = true;
  }
  return spans;
}

/** Files outside the owned roots with one generated value each. */
function patchedOutputs() {
  const profiles = readModelProfiles({ file: MODEL_PROFILES_PATH });
  const { opencode } = requireProfile({ profiles, name: profiles.default });
  const current = readFileSync(OPENCODE_CONFIG_PATH, "utf8");
  const spans = rootStringValues({
    text: current,
    key: "model",
    source: repositoryPath({ path: OPENCODE_CONFIG_PATH }),
  });
  if (spans.length !== 1)
    throw new Error(
      `${repositoryPath({ path: OPENCODE_CONFIG_PATH })}: expected one root "model" string, found ${spans.length}`,
    );
  const [{ start, end }] = spans;
  return new Map([
    [
      OPENCODE_CONFIG_PATH,
      current.slice(0, start) + JSON.stringify(opencode) + current.slice(end),
    ],
  ]);
}

/** Map every file and symlink under the output roots (symlinks are not followed). */
function actualOutputs({ roots }) {
  const actual = new Map();
  const walk = ({ dir }) => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink())
        actual.set(path, { symlink: readlinkSync(path) });
      else if (stat.isDirectory()) walk({ dir: path });
      else actual.set(path, { content: readFileSync(path, "utf8") });
    }
  };
  for (const root of roots) {
    const stat = lstatSync(root, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink())
      actual.set(root, { symlink: readlinkSync(root) });
    else if (stat?.isDirectory()) walk({ dir: root });
    else if (stat) actual.set(root, { content: readFileSync(root, "utf8") });
  }
  return actual;
}

const skillNames = [];
let check = false;
const args = process.argv.slice(2);
for (let index = 0; index < args.length; index++) {
  const arg = args[index];
  if (arg === "--check") check = true;
  else if (arg === "--skill") {
    const name = args[++index];
    if (!name || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name))
      throw new Error("--skill requires a shared skill name");
    if (!skillNames.includes(name)) skillNames.push(name);
  } else throw new Error(`Unknown option: ${arg}`);
}
const expected = expectedOutputs({ skillNames });
const previousRoots = readOwnership();
const currentRoots = [
  ...new Set(
    [...expected.keys()].map((path) =>
      basename(path) === "SKILL.md" ? dirname(path) : path,
    ),
  ),
];
// A scoped operation only changes selected entries; keep all other ownership.
const nextRoots = skillNames.length
  ? [...new Set([...previousRoots, ...currentRoots])]
  : currentRoots;
const manifest =
  JSON.stringify(
    nextRoots.map((path) => repositoryPath({ path })).sort(),
    null,
    2,
  ) + "\n";
expected.set(OWNERSHIP_PATH, { content: manifest });
const roots = [
  ...new Set([
    ...(skillNames.length ? currentRoots : [...previousRoots, ...currentRoots]),
    OWNERSHIP_PATH,
  ]),
];
// A scoped operation leaves agents and model selections untouched.
const patched = skillNames.length ? new Map() : patchedOutputs();
if (check) {
  const actual = actualOutputs({ roots });
  const stale = [
    ...[...new Set([...expected.keys(), ...actual.keys()])].filter(
      (path) =>
        JSON.stringify(expected.get(path)) !== JSON.stringify(actual.get(path)),
    ),
    ...[...patched].flatMap(([path, content]) =>
      readFileSync(path, "utf8") === content ? [] : [path],
    ),
  ];
  if (stale.length > 0) {
    const selection = skillNames.map((name) => ` --skill ${name}`).join("");
    console.error(
      `Generated agent config is stale; run scripts/generate-agent-config.mjs${selection}:\n${stale.map((path) => `  ${repositoryPath({ path })}`).join("\n")}`,
    );
    process.exit(1);
  }
} else {
  for (const root of roots) {
    if (root !== OWNERSHIP_PATH) rmSync(root, { recursive: true, force: true });
  }
  for (const [path, output] of expected) {
    mkdirSync(dirname(path), { recursive: true });
    if (output.symlink) symlinkSync(output.symlink, path);
    else writeFileSync(path, output.content);
  }
  for (const [path, content] of patched) writeFileSync(path, content);
}
