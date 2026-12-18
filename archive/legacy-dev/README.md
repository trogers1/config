# Legacy dev test specifications (not runnable here)

These are unchanged historical tests, not passing native coverage. To reproduce
them use a separate checkout of config at 1e43cfc5 (before cutover) with the
legacy launcher in an isolated home. Do not run the scripts here: their relative
paths and Python imports target the retired implementation.

Port useful remaining scenarios to the native dev repository via public commands:

- Lifecycle, workspace, profile and launch blockers used the removed registry
  and window parser. Native workflow, initializer and config resume cover a subset.
- Message tests imported limits from dev_message.py and expected Python's lone
  surrogate diagnostic. Native inbox and hook tests do not cover the entire suite.
- Branch refresh imported the Python scheduler; retain the signal/timeout cases
  for a future native test.
- Picker loading, bindings and fzf fixtures rely on legacy commands and text.
  Native picker tests cover grouping and colors, not every popup or pin/fold
  interaction. The private picker-view block of the old manager test is in
  tests/dev-manager.tmux.test.sh at that same revision.
- Help and learn have legacy diagnostic expectations. Native switch -h returns
  a usage error rather than successful help. Use a scratch DEV_CONFIG_REPO for
  any new learn test; the native executable does not infer it from the wrapper.

Active config tests exercise setup, Pi integration, manager, rename, resume and
fresh launches. The native repo owns CLI behavior and its test suite.
