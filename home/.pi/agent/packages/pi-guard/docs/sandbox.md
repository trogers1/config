# Bash sandboxing

`pi-guard` can apply kernel-enforced containment to Bash processes. It is
a profile capability: the normal permission gate still determines
whether a request is allowed, asked, or denied; the sandbox constrains the
approved command and every descendant process.

```mermaid
flowchart TD
  Request[Bash request] --> Gate[Permission gate]
  Gate -->|deny| Denied[Block with guidance]
  Gate -->|approved| Resolve[Resolve active profile sandbox]
  Resolve -->|disabled| Local[Pi local Bash]
  Resolve -->|unavailable + block| Blocked[Exit 126]
  Resolve -->|unavailable + warn| Local
  Resolve -->|active| Runtime[sandbox-runtime]
  Runtime --> Process[Command and process tree]
```

## Scope

The sandbox contains:

- LLM `bash` tool calls after they pass the permission gate, including nested
  calls from codemode through Pi's `ctx.executeTool()`.
- User-authored `!` and `!!` Bash through Pi's `user_bash` integration, subject
  to Pi handler ordering.
- Child processes, command substitutions, package scripts, compilers, and
  other effects not visible to the shell parser.

It does **not** contain Pi's in-process `read`, `write`, `edit`, `find`, or
`ls` tools, arbitrary custom tools, or execution initiated by other
extensions. Those remain governed by the normal permission gate. Pi's
in-process `grep` tool is blocked outright (see below). For a whole agent
boundary, run Pi itself in a container or VM.

## Bash result contract

Guard preserves Pi's Bash output schema and structured result fields, including
`output`, `truncated`, `full_output_path`, `full_output_error`, `exit_code`, and
`wall_time_seconds`. When Pi cannot save truncated output, it reports the reason
in `full_output_error` (and `details.fullOutputError`). A nonzero command exit
returns `isError: true` for the
model while retaining structured data for codemode callers. Guard also exposes
`details.exitCode` for compatibility with existing consumers.

When execution times out or is aborted, Guard returns an error result with exit
code 124 and schema-compatible structured content. An unavailable sandbox with
`onUnavailable: "block"` returns exit code 126 without executing the command.
Unexpected host result shapes fail loudly rather than being treated as success.

When a sandboxed command exits nonzero on macOS, Guard appends the operations
the kernel sandbox denied during that run, under `Kernel sandbox denied:`, for
example `file-write-create /path/to/file (touch)`. Guard reads them from the
macOS kernel log, attributed to the run by a per-run log tag, so concurrent or
earlier runs never mix in. Denials every process hits (such as
`sysctl-read kern.iossupportversion`) are omitted, and at most 20 are listed.
Guard waits up to 150 ms after a failed run for the log to catch up; successful
runs report nothing and do not wait. If the log stream is unavailable, the output
says so instead. The report is advisory and never changes the result.

## Profile configuration

All shipped profiles configure sandboxing. `builtin:default` and the restricted
workflow profiles deny network access; `builtin:default-with-net`,
`builtin:deps-mutator`, and `builtin:git-full` allow it. Custom profiles compose sandbox settings from their resolved parent unless they set
`sandbox: false`. `false` is a hard opt-out: it disables an inherited sandbox
rather than leaving an earlier parent setting in effect.

Set `sandbox` on a custom profile to choose its posture:

```jsonc
{
  "profiles": {
    "sandboxed": {
      "extends": ["builtin:default"],
      "sandbox": {
        "network": "deny",
        "extraWritePaths": ["build-cache"],
        "extraDenyReadPaths": ["~/Library/Keychains"],
        "extraDenyWritePaths": ["secrets/output"],
        "allowLocalBinding": true,
        "allowAppleEvents": true,
        "onUnavailable": "block",
      },
    },
  },
}
```

`network` is required:

- `"deny"` blocks network access.
- `"allow"` permits unrestricted network access.

`onUnavailable` defaults to `"block"`:

- `"block"` returns Bash exit code 126 when the backend cannot establish the
  requested boundary.
- `"warn"` visibly warns and falls back to ordinary local Bash.

The optional path arrays are additive:

| Field                 | Effect                                                                        |
| --------------------- | ----------------------------------------------------------------------------- |
| `extraWritePaths`     | Additional writable roots when policy-derived writes are too narrow.          |
| `extraDenyReadPaths`  | Additional kernel-enforced read denials.                                      |
| `extraDenyWritePaths` | Additional kernel-enforced write denials.                                     |
| `allowLocalBinding`   | Permits local Unix-domain and loopback listeners without external networking. |
| `allowAppleEvents`    | On macOS, permits Apple Events and LaunchServices handoffs such as `open`.    |

When `network` is `"allow"`, pi-guard permits sandbox-runtime's macOS
`com.apple.trustd.agent` service so Go-based TLS clients can validate server
certificates through macOS's trust service. `network: "deny"` does not permit
that service. This does not disable certificate verification.

`allowAppleEvents` defaults to `false`. It is a macOS-only opt-in that permits
Apple Events, the LaunchServices `lsopen` operation, and the small set of
LaunchServices Mach services needed by `open`. It does not relax filesystem
rules or network filtering, but it allows a sandboxed command to ask a host GUI
application (such as the default browser) to act outside the sandbox. Enable it
only for workflows, such as browser-launching test suites, that require that
handoff.

`allowLocalBinding` defaults to `false` when omitted; `builtin:default` enables
it because a normal local build/test toolchain commonly needs a Unix-domain or
loopback listener, such as `tsx`'s IPC socket. It does not allow external
network access, but permits communication with other local processes that can
reach the listener.

See the [sandbox runtime security
limitations](https://github.com/anthropic-experimental/sandbox-runtime#security-limitations)
for the upstream implementation details and risk assessment.

Configured filesystem paths reject NUL and line-break characters. `~` expands
to the current user's home directory; relative paths resolve from Pi's startup
working directory.

### Composition

`sandbox` is scalar profile metadata:

- An omitted value inherits the resolved parent value.
- `sandbox: false` explicitly disables inherited sandboxing.
- An object composes with an inherited sandbox object. Scalar values replace
  inherited values, while path arrays append to inherited arrays by default.
- `overwritePathArrays` replaces selected inherited path arrays. It accepts any
  of `extraWritePaths`, `extraDenyReadPaths`, `extraDenyWritePaths`, and
  `kernelUnenforcedProtectedPaths`; omitting the selected local array explicitly
  resets it to an empty list.
- Profile transforms do not alter sandbox metadata.

Profiles compose left to right: the first `extends` parent is the base, each
later parent is composed over it, then the declaring profile is composed last.
For one sandbox field, the declaring profile's scalar value has precedence;
path arrays append in that same order unless `overwritePathArrays` selects that
array. At translation time, protected denies are compiled first (except explicit
kernel waivers), write allows are accumulated, and sandbox write denies remain
carve-outs because the sandbox runtime gives denies precedence over allows.

### Raw declarations and authoring

The JSONC profile stores the **raw** local declaration, while `/sandbox` and
policy enforcement show the **effective** composed result. Keep these distinct:
an omitted `sandbox` inherits; editing a child must not copy all effective parent
values into that child. `sandbox: false` is the only declaration that disables
an inherited sandbox.

`/profile-add` has optional **Sandbox** and **Directory globs** sections in its
final overview, alongside the four rule sections (Bash, read paths, write paths,
and protected safeguards). A newly opened Directory globs section starts with
the trusted absolute startup CWD; remove every row to omit activation.
`/profile-edit` exposes those same six sections only for the active user-owned
profile. It edits local raw rules, sandbox, and
directory-glob declarations; identity and composition (`extends` and
transforms) are excluded. Directory activation and sandbox capability expansion
are reviewed separately and each need a second confirmation before the one
validated atomic save.

For each sandbox path array, the authoring UI defaults to **append inherited
paths**. Selecting **overwrite inherited paths** adds the field to
`overwritePathArrays`; selecting it with no local values intentionally resets
the inherited array. This applies to all four fields:
`extraWritePaths`, `extraDenyReadPaths`, `extraDenyWritePaths`, and
`kernelUnenforcedProtectedPaths`. A failed validation or revision conflict does
not partially write a profile; reload and retry from the retained creation draft
where offered.

The kernel-waiver field exists for narrow compatibility cases such as Git
metadata accessed implicitly by a Git/GitLab workflow. It remains gate-enforced;
keep any waiver exact and minimal.

## Policy translation

The active, fully composed profile is the source of truth. It compiles to a
backend-neutral `SandboxSpec` before Bash is executed.

### Filesystem

For every Pi process that enables filesystem sandboxing, pi-guard creates one
owner-only directory under `/private/tmp` (shown to sandboxed children as their
`TMPDIR`) and adds that exact directory to the kernel write roots. This avoids
SRT's unusable `/tmp/claude` fallback while keeping temporary compiler and tool
files isolated from sibling Pi processes and subagents. The directory is not
added to ordinary agent read/write path rules: it is an internal runtime
capability, not an agent workspace. Pi-guard removes it best-effort on process
exit and conservatively removes its own stale, current-user directories when
sandboxing first activates.

- Bash writes start denied. Only effective `writePaths` rules applicable to the
  `bash` context, plus `extraWritePaths`, open writable roots.
- `ask` write regions remain kernel-denied unless fully covered by an explicit
  configured `sandbox.extraWritePaths` root. This preauthorization uses literal
  containment only: globs or partial overlaps do not remove an ask denial.
  Ordinary strict-ancestor asks do not close the startup workspace, but remain
  carve-outs when contained in a broader opened root.
- `extraWritePaths` preauthorizes Bash containment only, not ordinary tool-gate
  permission. Direct path requests still ask. Approving an interactive ask
  prompt never dynamically widens the sandbox.
- Explicit subtree write denies (including ancestors of extra roots), protected
  denies, `extraDenyWritePaths`, and subagent narrowing still constrain extra roots.
  The relative `..` and `../**` boundary rules mean outside the startup workspace:
  even under `transform:deny-asks`, they preserve startup writes but deny opened
  sibling roots. If a wider grant contains startup CWD and outside-only denial
  cannot be represented, the sandbox stays tighter and reports that grant as
  untranslated.
- Effective protected denies become both read and write denials.
- Guard's own paths (its state tree) are floored for both reads and writes
  in every sandbox, whatever the profile allows: translation appends them,
  and their canonical forms, to the read and write denies after the overlap
  rules run, so a broad allow root or a subagent scope cannot drop them. A
  protected read-allow whose literal prefix equals, lies under or is an
  ancestor of a Guard root (a glob), or that equals or lies under one (a
  literal), is skipped and reported as untranslated; the sandbox stays
  available. Cost: a session rooted at an ancestor of a Guard root (for
  example `/` or `$HOME`) loses its `.env.*` read exceptions in the kernel.
- The gate is the guarantee for Pi-native tools, which run in-process outside
  the kernel sandbox. It clamps with containment: a path equal to or under a
  Guard root is denied before any rule is ranked, compared on darwin as APFS
  does (full case folding, so `auth.jſon` is `auth.json`, and NFC), so no
  profile allow, however specific, out-ranks it. The floor is deny-only; no
  profile can raise it to ASK yet. A profile's own protected allow or ask
  under a Guard path is dropped from the adopted rules, and
  `/profile-warnings` lists what was dropped. A sandbox of kind `none` has
  the gate floor only. Pi's `find` can still list names under a Guard root
  from an ancestor root (below).
- Pi's credentials (`auth.json` in `~/.pi/agent`, in the runtime agent
  directory and in each reported agent directory, spelled and canonical)
  have the same absolute floor (F11). The gate denies a credential file
  whenever the ranked protected rules do not, so an allow that out-ranks
  or ties with the deny (`<dir>/auth.json*`, relative, unanchored) loses,
  with the credential guidance. In the kernel a protected read allow whose
  glob, as spelled or with its prefix canonicalized, matches a credential
  file (or a literal equal to one) is skipped and reported as
  untranslated; unlike a Guard root, the match is exact, so the shipped
  `.env.*` exceptions keep working in a session rooted at `~/.pi/agent`.
  A profile's own allow or ask naming a credential file is dropped, the
  profile still loads, and `/profile-warnings` lists it as a credential.
  A `kernelUnenforcedProtectedPaths` waiver never lifts these files' denies:
  one naming the `auth.json` of `~/.pi/agent` or the runtime agent directory
  is a configuration error, and one naming a reported directory's is ignored
  and reported as having no kernel meaning. The catalog's wider
  `**/.pi/agent/auth.json` deny, which covers copies elsewhere, is not part
  of the floor, so a waiver of it still removes it from the kernel.
- Pi's `grep` tool is blocked in every profile. It runs `rg` in-process,
  outside the kernel sandbox, and forwards a single caller glob that would
  replace Guard's exclusions. Search with Bash + `rg` instead: pi-guard
  appends `--iglob '!…'` exclusions after the caller's options, so caller
  globs cannot re-include a protected path. Sessions under a no-shell
  profile therefore have no content search.
- Pi's `find` tool stays allowed. The gate checks its `path` but not its
  `pattern`, and it runs `fd --hidden` in-process, so from a root at an
  ancestor of a Guard root (for example `/` or `$HOME`) it can list file
  names, never contents, under Guard roots and other protected trees. This
  is deferred.
- Without a sandbox (kind `none`, or an unavailable backend under
  `onUnavailable: "warn"`), Bash relies on the gate and the injected `rg` exclusions only.
  Recursive readers of an ancestor of a Guard root (`grep -r`, `tar`,
  `cp -r`) and `rg` from a case-variant _relative_ root are not floored.
  With the sandbox on, the kernel is the guarantee. The daemon never runs a
  shell command without an active sandbox: `call.begin` refuses it with
  `call_not_allowed`.
- A `kernelUnenforcedProtectedPaths` waiver that names a Guard path (or
  lies under one) is rejected as a configuration error.
- A protected allow can restore a protected read exception, but never grants
  write access on its own. Denies take precedence over allows, including a
  sandbox write-deny carve-out over an allowed root.
- If the backend cannot preserve a required restriction or protected-path
  precedence, sandbox preparation fails closed.
- If it cannot represent an allow, the sandbox stays active but remains
  tighter than the gate.

`readPaths` deliberately does not become a Bash read allowlist. Dedicated
read-tool policy and arbitrary Bash runtime reads have different requirements;
Bash reads are constrained by protected-path denials instead.

### Protected-path waivers

Some workflows need a protected path in an implicitly accessed process, such
as Git metadata. A profile may leave an exact protected deny gate-only:

```jsonc
{
  "sandbox": {
    "network": "allow",
    "kernelUnenforcedProtectedPaths": ["**/.git", "**/.git/**"],
  },
}
```

Every waiver must exactly match an effective protected deny pattern. It does
not relax the permission gate, and `/sandbox` reports it as a kernel coverage
waiver. This is a **full read/write kernel waiver**, not a read-only or Git-only
exception: every approved process and its descendants can read matching contents
and potentially write matching files within otherwise writable roots. Direct
read/write/edit requests and analyzable Bash path references remain gate-protected;
opaque child-process access is no longer kernel-denied by that protected rule.
Other sandbox restrictions still apply. Waivers inherit into child profiles unless
explicitly overwritten. Keep waivers exact and minimal and approve that tradeoff
before using them for implicitly accessed files such as `.npmrc` or `*.tfvars`.

If Git inventory fails with a protected-path error, its status is unknown, not
clean. Do not hide the error by excluding files or ignoring the failed command.
A profile owner can choose an explicit waiver after reviewing the above tradeoff;
a workflow must otherwise stop and report the denied access.

### Git mutation compositions

`builtin:committer` and `builtin:git-full` include writable Git metadata roots
(`/**/.git` and descendants), so Git can update a linked worktree's index,
objects, and refs even when the shared `.git` directory is outside startup CWD.
Direct metadata access remains protected at the permission gate; these roots do
not open sibling checkout files. Explicit denies and subagent scopes still apply.

`ruleset:git-commit` and `ruleset:git-refs` add command permissions, not those
sandbox roots. A custom composition that needs linked-worktree mutations should
inherit `builtin:committer` (or `builtin:git-full`), rather than only the command
rule sets. Remember that sandbox scalars compose too: `builtin:committer` selects
`network: "deny"`, so a network-enabled composition must explicitly retain
`network: "allow"` if that is its intended posture.

### Subagent scopes

When `PI_SUBAGENT_PERMISSIBLE_GLOBS` is present, its normalized roots narrow
both the ordinary path gate and sandbox writable roots. A scope can only
reduce profile/configured write access; it cannot add write access, remove a
protected denial, or affect networking.

On macOS, runtime scratch is separate from task scope: Guard resolves the
current user's OS temp directory with `getconf DARWIN_USER_TEMP_DIR`, validates
its canonical location and ownership, and preserves that exact root only when
the effective parent sandbox already authorizes it. Parent/role restrictions
and protected-path denies still apply. Other configured extra roots are still
clipped to task scope; this is not a blanket `/var/folders` grant.

This supports system `/usr/bin/mktemp -d`, which on macOS uses the OS user-temp
root even when `TMPDIR` points to Guard's private directory. The shared user-temp
root is **not process-isolated**: authorized children can access other unprotected
scratch files belonging to the same user, including other processes' temporary
workspaces. Keep sensitive data protected and real workspaces outside shared
scratch. A restrictive parent that does not authorize this root retains the
denial; an explicit `mktemp -d "${TMPDIR%/}/prefix.XXXXXX"` template can instead
use Guard's private operational directory.

## Resolution and lifecycle

Sandbox resolution produces one of three states:

| State         | Bash behavior                                                                                                                                         |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `none`        | The selected profile has no sandbox or explicitly uses `false`; local Bash runs normally.                                                             |
| `unavailable` | The backend, configuration, or translation cannot establish the boundary; behavior follows `onUnavailable`, except configuration errors always block. |
| `active`      | Bash uses prepared sandbox operations.                                                                                                                |

Resolution is performed at session start, profile activation, UI/prompt
updates, and again immediately before execution. Profile activation is
serialized; it clears prepared state before resolving the new profile. The
runtime is process-global, so preparation, execution, and disposal are also
serialized.

The extension registers one switchable `bash` override. While sandboxing is
active, it verifies that this override still owns the effective Bash tool; a
replacement by another extension blocks execution rather than running an
unknown implementation outside the requested boundary.

## Status and inspection

Use `/sandbox` to inspect the current posture. Use `/sandbox-off` to disable
Bash sandboxing for the current session. `/sandbox-on` clears that override and
returns to the active profile's configured posture. Use `/sandbox-on-force` to
explicitly force a conservative no-network sandbox for a profile with
`sandbox: false`; filesystem restrictions still derive from that profile's
resolved policy. The override is persisted in session history. The status
indicator uses `🔐` when sandboxing is on and `❌` when it is off. Active output
includes the backend, network mode, effective writable roots, subagent scope,
Bash-tool ownership, and coverage summary. The report distinguishes:

| Coverage category       | Meaning                                                                                                             |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `uncoveredRestrictions` | Required restriction the backend/compiler cannot prove; sandbox activation blocks.                                  |
| `waivedRestrictions`    | Explicit profile-authorized gate-only protected restriction or ask region fully preauthorized by extra write roots. |
| `untranslatedAllows`    | Gate may allow access that the kernel intentionally keeps denied.                                                   |
| `noKernelMeaning`       | Policy concept that has no Bash filesystem boundary, such as dedicated-tool `readPaths`.                            |

The agent prompt also describes an active sandbox's backend and network posture
or explains why Bash is blocked/falling back.

## Backend support

The implementation uses `@anthropic-ai/sandbox-runtime` behind
[`modules/sandbox.lib`](../modules/sandbox.lib/). macOS is the currently
verified target and uses `sandbox-exec`. If the runtime or prerequisite is not
available, the selected profile's unavailable posture applies.

The backend is intentionally isolated from policy translation, which lives in
the portable core
([`modules/core.lib/sandboxPolicy.ts`](../modules/core.lib/sandboxPolicy.ts)).
`translateSessionSandbox`
([`modules/core.lib/sandboxSession.ts`](../modules/core.lib/sandboxSession.ts))
adds the session's runtime requirements, scratch directory and user-temp
exception before and after it:

```mermaid
flowchart LR
  Policy[Resolved ProfilePolicy] --> Session[translateSessionSandbox]
  Scope[Subagent scope] --> Session
  Session --> Translate[translatePolicy]
  Translate --> Spec[SandboxSpec + coverage]
  Spec --> Resolve[resolveSandbox]
  Resolve --> Backend[sandbox-runtime adapter]
  Backend --> Operations[Pi BashOperations]
```

## Operational limitations

- Bash tool ownership and `user_bash` interception depend on Pi extension load
  order. An earlier `user_bash` handler may handle user Bash before this
  package sees it.
- Sandboxing does not grant permission: command, protected-path, and prompt
  decisions still come from the normal gate.
- A sandboxed profile can still modify any workspace locations that its
  resolved Bash `writePaths` allow.
