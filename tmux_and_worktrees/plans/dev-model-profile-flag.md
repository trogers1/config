# dev: `--model-profile NAME` launch option

## Status

Optional follow-up, not scheduled. Taylor decided on 2026-12-08 to ship
per-process Pi model profiles without a `dev` flag and decide on this later.
Until then, select a profile inside the session (`/model-profile NAME`) or
set a repository default once (`/model-profile --save-repo NAME`). Every
worktree of the repository shares that default.

## Goal

Let `dev new|open|tree --model-profile NAME` start a fresh Pi session on a
named profile from `~/.pi/agent/model-profiles.json`. This mirrors the way
`--agent-profile NAME` selects the pi-guard startup profile today.

## Current baseline

- Pi accepts `--model-profile NAME`, registered by pi-guard-subagents
  (`extensions/model-profile-command.ts`). An unknown name or invalid config
  makes startup exit 1 before any prompt runs.
- Selection order: flag or `/model-profile` first, then
  `<git-common-dir>/pi-model-profile`, then the config's `default`. The
  selection lives on the Pi process only. It is not stored in the session
  transcript and child processes do not inherit it.
- `dev` launch options are parsed in `bin/lib/dev_launch.sh`
  (`tmux_worktree_parse_launch_options`). They are validated and snapshotted
  by `bin/lib/dev_launch.py` into a private, one-shot manifest, and `run`
  turns that manifest into argv:
  - Manifest keys are a fixed set: `{version, agent, prompt_file,
    prompt_sha256, agent_profile}`. `read_manifest` rejects any other key
    set.
  - `--agent-profile` is Pi-only. It is checked in `validate_input` and again
    in `run`, which appends `--guard-profile=NAME` (always with `=`, so Pi
    cannot parse the value as a flag).
  - Launch options exist only for fresh sessions.
    `tmux_worktree_reject_existing_launch` refuses them for an existing
    session.
- `dev resume-all` relaunches with `pi --session <transcript>` and no launch
  options (`bin/lib/dev_registry.py`).

## Design

1. **Parse.** Add `--model-profile` to the value-taking options in
   `tmux_worktree_parse_launch_options`, held in a new `launch_model_profile`
   global. Allow it once and require a non-empty value, like
   `--agent-profile`. Include it in `tmux_worktree_has_launch_options`, so it
   needs a fresh session and creates a manifest.
2. **Forward.** Pass `--model-profile=NAME` from
   `tmux_worktree_validate_launch` and `tmux_worktree_prepare_launch` to
   `dev_launch.py validate|prepare`.
3. **Manifest.** Add a `model_profile` key (string or null). Bump
   `SCHEMA_VERSION` to 2 and make `read_manifest` accept exactly the v2 key
   set. Old v1 manifests are short-lived one-shot launches, so reject them
   with the existing invalid-schema error rather than adding a compatibility
   path. Relax the "profile-only manifest" rule so a manifest is valid when
   it has a prompt, an agent profile or a model profile.
4. **Validate.** Pi-only, like `--agent-profile`. Claude has no per-process
   model profile, so reject it there rather than translate it. Validate the
   name against the profile config Pi will read:
   `$PI_CODING_AGENT_DIR` or `~/.pi/agent`, then `model-profiles.json`.
   - Preferred: a small package-owned CLI in pi-guard-subagents (for example
     `bin/model-profile.mjs --check NAME`) that imports
     `readModelProfiles`/`requireProfile` from `extensions/model-profiles.ts`.
     That way there is one parser. This follows
     `dev_agent_profile.py`'s rule that validation belongs to the
     package-owned CLI.
   - Do not reimplement the JSON schema in Python.
5. **Run.** Validate again at Enter time (the config may have changed after
   staging), then append `--model-profile=NAME`. Keep the `=` form.
6. **Help and docs.** Update the `bin/dev` usage, `commands/dnew`,
   `commands/dtree` and the launch section of `README.adoc`.

## Decisions to confirm

- **Resume semantics.** `dev resume-all` relaunches without the original
  flag, so a resumed Pi process falls back to the repo or global default.
  The session keeps its recorded main model, but subagent tiers follow the
  fallback profile. Options:
  - (a) Accept and document it. The repo default covers the common case.
  - (b) Record the chosen profile in the dev registry and pass it on resume.
    This touches the exact-resume path, which is deliberately minimal.
  - (c) Make the Pi extension persist the selection as a session custom
    entry, so `pi --session` restores it. This is the most general option
    and also covers plain `pi --resume`. It changes the extension, not
    `dev`.

  Recommendation: (c) if resume drift proves annoying, otherwise (a).
- **Interaction with `--model`.** The configured agent command is fixed
  (`pi`), so `dev` never passes `--model`. No conflict today.
- **Pi-only checks.** Profile names are restricted to `[a-z0-9-]`, so the
  value is shell-safe. The manifest path still never puts it through a
  shell.

## Tests

- `tests/dev.test.sh` / a `dev-model-profile.test.py`, modeled on
  `tests/dev-agent-profile.test.py`:
  - the manifest records the profile;
  - Claude rejects the flag;
  - a duplicate flag is rejected;
  - an unknown name fails before checkout or session creation;
  - an existing session is refused;
  - staged-then-run revalidates after the config changes;
  - the fake agent receives `--model-profile=NAME`.
- One real Pi check, reusing the `tests/model-profiles.test.ts` harness, that
  the forwarded argv selects the profile (the provider request names the
  profile's main model).

## Out of scope

- A shell `PI_MODEL_PROFILE` environment variable. It would leak into child
  processes and break per-process isolation.
- Claude Code or opencode per-process selection.
