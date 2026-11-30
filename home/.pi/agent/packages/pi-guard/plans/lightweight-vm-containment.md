# Lightweight VM alternative to Seatbelt (follow-up note)

## Why

Guard's per-command containment uses `sandbox-exec`/Seatbelt profiles, which
Apple has deprecated with no public replacement. The guard daemon plan accepts
that risk for v1 (B6 in
[the decision register](harness-agnostic-guard-server.md#decision-register))
behind the single `sandbox.lib` backend interface. This note records the
follow-up so it is not forgotten.

## Look into

- Candidates: Apple Virtualization.framework, Apple's Containerization
  framework / `container` tool (Linux containers in lightweight VMs), and
  Lima/colima-style VMs.
- Per-command startup latency vs a warm, reused VM per session.
- Mapping the session root and allowed read/write paths into the guest
  (virtiofs/shares), with Guard paths never mounted writable.
- Network policy equivalent to today's deny/allow and local binding.
- Credentials and tools commands need (git, SSH agent, npm caches, keychain),
  and macOS-only tools that cannot run in a Linux guest.
- Fit behind `sandbox.lib` and `guard-exec` without changing policy semantics.

## Trigger

Start when Apple removes or breaks `sandbox-exec`, when the startup self-check
fails, or when an outer whole-harness ceiling is revisited after v1 (D5).
