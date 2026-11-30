# Bash: read roles for operands of write-capable commands

## Goal

Let Guard tell which operands of a Bash command are only read, so that read
policy applies to them even when the command as a whole can write. The
first use is pnpm projects, where agents read and run dependency code
through `node_modules`.

This is a plan for later consideration. Taylor decided on 2026-11-11 to
document the over-deny and decide on a fix later.

## Current baseline

- Since G1, protected-path rules also apply to the path a request reaches
  through links.
- pnpm links each `node_modules` entry into its package store
  (`~/.cache/pnpm`, `~/Library/pnpm/store`), which the default pnpm-store
  rules protect (`pnpmStoreProtectedRules` in `modules/dependencyCaches.ts`).
- `linkFollowingProtectedRules` in `modules/shell/pathPolicy.ts` drops
  exactly those rule objects, for read contexts only, when the request
  reaches the store through a `node_modules` entry. The entry is `pkg` or
  `@scope/pkg`, and the `node_modules` directory holding it must not itself
  be protected.
  - Exempt: the read, grep and find tools, and Bash proven readers (`cat`,
    `head`, `wc`). Ordinary rules then decide the store path, which asks
    outside the workspace unless a rule allows it.
  - Denied: writes through the link, the store named directly, other links
    into the store, and other caches.
- The Bash classifier (`modules/shell/classify.ts`) marks an operand
  `access: "read"` only when it proves the command reads it. Every other
  operand is gated in the `bash` (write) context, so the exemption does not
  apply.

## The over-deny

In a pnpm project these are denied with the dependency-cache guidance,
although each only reads the dependency:

- `node node_modules/react/index.js`
- `rg x node_modules/react`, `grep x node_modules/react/index.js`
- `diff node_modules/react/index.js other.js`
- `cp node_modules/react/index.js out.js` (the source)
- `tar -cf out.tar node_modules/react` (the source)

Before G1 these were allowed. They are pinned in
`integrationTests/symlinkGate.test.ts` ("still denies a Bash read the
classifier treats as a write"). Running `node_modules/.bin/<tool>` as the
command name is not path-gated, so it is allowed.

## Proposed design

1. **Per-operand roles.**
   - Extend command adapters so write-capable commands mark the operands
     they only read: the `cp` and `tar -c` sources, the `diff` operands,
     the `rg` and `grep` paths, and the `node` script argument.
   - Their destinations and in-place targets stay write operands.
   - An unknown command keeps today's conservative write role.
2. **Thread the role to the gate.**
   - A read-role operand is evaluated with read policy (`readPaths` and a
     read context) in `evaluateToken`, so `linkFollowingProtectedRules` and
     ordinary read rules apply.
   - The command's write operands are unaffected.
3. **Order.** `rg` and `grep` come first, since searching dependency code
   is the most common case; then `node` scripts, `diff`, and the `cp` and
   `tar` sources.

## Risks

- A wrongly classified read role turns a write into a read decision.
  Each adapter needs tests that the write operands of the same command
  are still gated as writes, including redirections and options that take
  output paths (`rg --pre`, `tar -f`, `cp -t`).
- `node` executes the script, and the script can write anything. A read
  role for the script argument changes only how that path is decided, not
  what the process may do. The kernel sandbox still bounds the process.

## Acceptance tests

- Each command above, through the real extension in a pnpm layout: the read
  operand is decided as a read (allowed where a rule allows the store,
  otherwise asked), and a write operand of the same command through the
  link is denied.
- Unknown commands with the same operands stay denied.
- Rewrite the existing over-deny pins as the new expected results.
