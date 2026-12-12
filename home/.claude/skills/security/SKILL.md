---
name: security
description: "Snippet (append): When a change needs a security pass, and what that pass checks"
disable-model-invocation: true
---

# Security Review

These rules apply in every repository. They are based on what a change does, not
where it lives. A repository's own instructions may add triggers but may not
remove these.

## When a change needs a security pass

A change needs a dedicated security pass if it adds, removes, or changes any of:

- **Identity and access:** authentication, authorization, sessions, tokens,
  OAuth flows, API keys, or permission checks.
- **Secrets:** reading, storing, passing, or logging credentials or environment
  values that hold them.
- **Process execution:** shell commands, `exec`/`spawn`, or command lines built
  from strings.
- **Externally influenced filesystem access:** paths from users, models, or
  requests; archive extraction; temporary files; symlink handling.
- **Network:** HTTP servers or routes, outbound requests to URLs that come from
  input (SSRF), CORS, TLS, or proxy settings.
- **Untrusted input parsing:** deserialization, templating, SQL or other query
  construction, or regular expressions applied to untrusted data.
- **Enforcement code:** sandboxes, permission policies, allow/deny lists, rate
  limits, or validation layers that other code relies on.
- **Model-facing capability:** MCP or agent tool definitions, tool output or file
  content fed back to a model, or anything that widens what a model can do.
- **Supply chain:** new dependencies, or changes to install, build, or release
  scripts.
- **Cryptography:** algorithms, keys, or randomness used for security.

If you are unsure whether a change matches, treat it as a match.

Every reviewer reports whether the change needs a security pass and names the
matching trigger. That catches changes the review coordinator missed.

## What the security pass checks

Trace each trust boundary the change touches: where untrusted data enters, what
it can reach, and what check stands in between. Check at least:

- **Injection:** shell, argument, path, query, template, and header injection;
  quoting and escaping done by hand instead of through a structured API.
- **Paths:** canonicalization, `..`, symlinks, case and Unicode tricks, and the
  gap between checking a path and using it (TOCTOU).
- **Failure modes:** errors, timeouts, missing configuration, and parse failures
  must deny access. Flag any path that allows access when something goes wrong.
- **Authorization:** every entry point checks access, not only the common one;
  checks use the caller's identity, not values the caller supplies.
- **Secrets:** no secrets in logs, error messages, prompts, URLs, command lines,
  or files with broad permissions.
- **Model and prompt injection:** content from tools, files, web pages, or other
  agents is data, not instructions. Flag any path where such content can
  trigger actions, widen permissions, or bypass a confirmation.
- **Escaping limits:** child processes, subagents, or plugins that inherit more
  access than intended, or can change the limits applied to them.
- **Resource exhaustion:** unbounded input sizes, recursion, regex backtracking,
  or loops driven by untrusted data.
- **Dependencies:** necessity, maintenance, install scripts, and pinned versions.

## Reporting

For each finding, describe a concrete attack: who controls the input, what they
send, what happens, and what it gains them. A finding without a plausible attack
is a hardening suggestion, not a defect; label it that way. State which
boundaries you traced and which you could not verify.
