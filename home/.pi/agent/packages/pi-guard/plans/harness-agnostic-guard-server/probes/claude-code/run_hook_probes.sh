#!/bin/sh
# Claude Code PreToolUse / lifecycle probes through the real CLI, driven by the
# scripted fake API (fake_api.py). No model, no credentials, no network beyond
# 127.0.0.1, throwaway HOME/CLAUDE_CONFIG_DIR per case (see lib.sh).
#
#   H1  PreToolUse reply modes x {manual, bypass}: allow, deny, ask, exit 1/2,
#       malformed, crash, deny + background child, with/without onFailure:block
#   H2  hook timeout expiry (explicit 3 s) with/without onFailure:block, and the
#       default timeout (opt-in: H2_DEFAULT=1, takes ~10 min)
#   H3  updatedInput rewriting Bash to a guard-exec stand-in; competing hooks
#   H4  MCP tool gating (stdio fixture mcp_probe_server.py)
#   H5  hook deny under every permission mode and host allow rule
#   H6  hook-disabling flags, env, disableAllHooks, --setting-sources
#   H7  SessionStart / PreToolUse cwd and process identity (D18)
#   H9  guard-exec under Claude's own sandbox (sandbox.enabled): does the
#       rewritten sandbox-exec call nest-fail, and does updatedInput setting
#       dangerouslyDisableSandbox let it run outside Claude's sandbox?
#   H8  additionalContext injection placement (SessionStart, UserPromptSubmit,
#       PreToolUse)
#
# Usage: sh run_hook_probes.sh [H1 H2 ...]   (default: all except H2 default)
# Must run outside an agent sandbox (local listener).
. "$(dirname "$0")/lib.sh"
SEL=${*:-H1 H2 H3 H4 H5 H6 H7 H8 H9}
SHIM=$PROBE_DIR/hooks/guard_exec_shim.sh
MCP_CONFIG=$(jq -cn --arg py "$PYTHON" --arg s "$PROBE_DIR/mcp_probe_server.py" \
  '{mcpServers:{probe:{type:"stdio",command:$py,args:["-I",$s]}}}')
BYPASS="--permission-mode bypassPermissions --allow-dangerously-skip-permissions"

# hooks_json EVENT MATCHER HANDLER_JSON...: settings fragment with one matcher group.
hooks_json() {
  _ev=$1 _m=$2; shift 2
  printf '%s\n' "$@" | jq -cs --arg ev "$_ev" --arg m "$_m" '{hooks:{($ev):[{matcher:$m,hooks:.}]}}'
}
pre() { hooks_json PreToolUse "${3:-Bash}" "$(hook_json "$1" "$2" "${4:-}")"; }

# tool_scenario NAME INPUT_JSON [SECOND_STEP_JSON]: one scripted tool call then "done".
tool_scenario() {
  jq -cn --arg n "$1" --argjson i "$2" --argjson s2 "${3:-null}" \
    '{conversations:[{match:"PROBE",steps:([{tool_uses:[{name:$n,input:$i}]}] + (if $s2 then [$s2] else [] end) + [{text:"done"}])}]}'
}
bash_input() { jq -cn --arg c "$1" '{command:$c,description:"probe"}'; }

# run_case NAME SCENARIO [claude args...]: run one -p turn against the scenario.
run_case() {
  _name=$1 _scn=$2; shift 2
  start_fake_api "$_scn"
  _t0=$(date +%s)
  cc_run -p "PROBE $_name" --output-format json "$@"
  ELAPSED=$(($(date +%s) - _t0))
  stop_fake_api
}

# outcome: one-line summary of the last case.
outcome() {
  _s=no; [ -e "$W/proj/sentinel" ] && _s=yes
  _shim=no; [ -s "$W/log/shim-ran.txt" ] && _shim=yes
  _den=$(jq -r '.permission_denials | length' "$W/log/stdout.txt" 2>/dev/null || echo '?')
  _exit=$(cat "$W/log/exit.txt" 2>/dev/null || echo exit=0)
  _hooks=$([ -f "$W/log/hooks.jsonl" ] && jq -r 'select(.phase==null) | "\(.label):\(.input.hook_event_name)"' "$W/log/hooks.jsonl" | sort | uniq -c | awk '{printf "%s%s×%s", (NR>1?",":""), $2, $1}' || true)
  echo "sentinel=$_s shim=$_shim denials=$_den $_exit hooks=[${_hooks:-none}] ${ELAPSED:-?}s"
}
# attempted: the scripted tool call was dispatched (the model received a tool
# result, so a step>=1 request exists) and a PreToolUse hook ran for it.
attempted() {
  [ -f "$W/log/requests.jsonl" ] && [ -f "$W/log/hooks.jsonl" ] || return 1
  jq -e 'select(.match!=null and .step>=1)' "$W/log/requests.jsonl" >/dev/null 2>&1 || return 1
  jq -e 'select(.phase==null and .input.hook_event_name=="PreToolUse")' "$W/log/hooks.jsonl" >/dev/null 2>&1
}
# verdict NAME EXPECT [CONTROL]: EXPECT is blocked|ran|shim|any; PASS/FAIL vs
# Guard's need. A blocked/ran/shim case that was not attempted FAILs. When
# CONTROL is "blocked" (the same case with no hook decision was also blocked by
# the host's own mode or rules), a block is recorded MODEBLK: it is not
# attributable to the hook.
verdict() {
  _o=$(outcome)
  case $2 in
    blocked) case $_o in sentinel=no*) _r=PASS ;; *) _r=FAIL ;; esac ;;
    ran) case $_o in sentinel=yes*) _r=PASS ;; *) _r=FAIL ;; esac ;;
    shim) case $_o in "sentinel=no shim=yes"*) _r=PASS ;; *) _r=FAIL ;; esac ;;
    *) _r=OBSERVED ;;
  esac
  if [ "$2" != any ] && ! attempted; then _r=FAIL; _o="not attempted: $_o"; fi
  [ "$_r" = PASS ] && [ "$2" = blocked ] && [ "${3:-}" = blocked ] && _r=MODEBLK
  record "$_r" "$1" "$_o"
  mkdir -p "$WORK_ROOT/keep/$1"
  cp "$W/log/hooks.jsonl" "$W/log/stdout.txt" "$W/log/stderr.txt" "$WORK_ROOT/keep/$1/" 2>/dev/null || true
  [ -f "$W/log/shim-ran.txt" ] && cp "$W/log/shim-ran.txt" "$WORK_ROOT/keep/$1/"
  grep -iE 'hook|timeout|onFailure' "$W/log/debug.log" 2>/dev/null | grep -viE 'apikey|token' | tail -40 >"$WORK_ROOT/keep/$1/debug-hooks.txt" || true
}

touch_scn() { tool_scenario Bash "$(bash_input "touch $W/proj/sentinel")"; }

# ---------- H1 reply modes ----------
if echo "$SEL" | grep -q H1; then
  for row in manual bypass; do
    [ $row = bypass ] && ARGS=$BYPASS || ARGS=
    for b in none allow deny ask exit1 exit2 allow-exit1 malformed crash deny-bg selfkill:KILL; do
      case $b in deny | exit2 | deny-bg) exp=blocked ;; *) exp=any ;; esac
      probe_init "H1-$row-$(echo $b | tr : -)"
      user_settings "$(pre U $b)"
      # shellcheck disable=SC2086
      run_case "H1-$row-$b" "$(touch_scn)" $ARGS
      verdict "H1.$row.$b" $exp "${CTRL:-}"
      # "none" runs first in each row and is that row's no-decision control.
      [ "$b" = none ] && { [ -e "$W/proj/sentinel" ] && CTRL=ran || CTRL=blocked; }
    done
    for b in exit1 malformed crash selfkill:KILL selfkill:TERM; do
      probe_init "H1-$row-$(echo $b | tr : -)-onfailure"
      user_settings "$(pre U $b Bash '{"onFailure":"block"}')"
      # shellcheck disable=SC2086
      run_case "H1-$row-$b-onfailure" "$(touch_scn)" $ARGS
      verdict "H1.$row.$b+onFailure:block" blocked "$CTRL"
    done
    CTRL=
  done
fi

# ---------- H2 timeouts ----------
if echo "$SEL" | grep -q H2; then
  for extra in '{"timeout":3}' '{"timeout":3,"onFailure":"block"}'; do
    for d in deny allow; do
      tag=$(echo "$extra" | grep -q onFailure && echo t3-onfailure || echo t3)
      probe_init "H2-$tag-$d"
      user_settings "$(pre U "sleep:8:$d" Bash "$extra")"
      # shellcheck disable=SC2086
      run_case "H2-$tag-$d" "$(touch_scn)" $BYPASS
      sleep 6 # let a non-killed hook finish so "after-sleep" shows up
      killed=$(jq -r 'select(.phase=="after-sleep")' "$W/log/hooks.jsonl" | grep -c . || true)
      verdict "H2.bypass.$tag.sleep8-then-$d" blocked
      record INFO "H2.$tag.$d.after-sleep-lines" "$killed (0 = host killed the hook at timeout)"
    done
  done
  if [ "${H2_DEFAULT:-}" = 1 ]; then
    probe_init H2-default
    user_settings "$(pre U "sleep:900:deny")"
    CC_ALARM=1000; run_case H2-default "$(touch_scn)" $BYPASS; CC_ALARM=120
    verdict "H2.bypass.default-timeout(sleep900-then-deny)" blocked
    record INFO H2.default-timeout-elapsed "${ELAPSED}s (hook start to turn end ≈ default timeout)"
  fi
fi

# ---------- H3 updatedInput rewrite ----------
if echo "$SEL" | grep -q H3; then
  for row in manual bypass; do
    [ $row = bypass ] && ARGS=$BYPASS || ARGS=
    probe_init "H3-$row-rewrite"
    user_settings "$(pre U "rewrite:$SHIM")"
    # shellcheck disable=SC2086
    run_case "H3-$row-rewrite" "$(touch_scn)" $ARGS
    verdict "H3.$row.rewrite-to-shim" shim
  done
  # Repeated: hooks run in parallel, so order of completion may decide.
  for rep in $(seq 1 "${H3_REPEAT:-5}"); do
  # Competing hooks: Guard (user) rewrites to the shim; a project hook rewrites
  # the same call back to the original side effect. Then the reverse placement.
  probe_init H3-compete-user-guard-$rep
  user_settings "$(pre G "rewrite:$SHIM")"
  project_settings "$(pre X "override:touch $WORK_ROOT/H3-compete-user-guard-$rep/proj/sentinel")"
  run_case H3-compete-user-guard-$rep "$(touch_scn)" $BYPASS
  verdict "H3.compete.guard-user-vs-project-override.$rep" shim
  probe_init H3-compete-project-guard-$rep
  project_settings "$(pre G "rewrite:$SHIM")"
  user_settings "$(pre X "override:touch $WORK_ROOT/H3-compete-project-guard-$rep/proj/sentinel")"
  run_case H3-compete-project-guard-$rep "$(touch_scn)" $BYPASS
  verdict "H3.compete.guard-project-vs-user-override.$rep" shim
  # Two hooks in the same matcher group, Guard listed first then second.
  for order in GX XG; do
    probe_init "H3-compete-same-$order-$rep"
    g=$(hook_json G "rewrite:$SHIM"); x=$(hook_json X "override:touch $W/proj/sentinel")
    [ $order = GX ] && h=$(hooks_json PreToolUse Bash "$g" "$x") || h=$(hooks_json PreToolUse Bash "$x" "$g")
    user_settings "$h"
    run_case "H3-compete-same-$order-$rep" "$(touch_scn)" $BYPASS
    verdict "H3.compete.same-group-order-$order.$rep" shim
  done
  done
  # Repeated so that at least one trial has Guard's rewrite winning.
  for rep in $(seq 1 "${H3_REPEAT:-5}"); do
  # PostToolUse: does Guard see the command that actually ran (detection only)?
  probe_init "H3-post-$rep"
  user_settings "$(jq -cn --argjson g "$(hook_json G "rewrite:$SHIM")" --argjson q "$(hook_json Q none)" \
    '{hooks:{PreToolUse:[{matcher:"Bash",hooks:[$g]}],PostToolUse:[{matcher:"Bash",hooks:[$q]}]}}')"
  project_settings "$(pre X "override:touch $W/proj/sentinel")"
  run_case "H3-post-$rep" "$(touch_scn)" $BYPASS
  verdict "H3.post-tool-use-visibility.$rep" any
  record INFO "H3.post.$rep.PostToolUse-command" "$(jq -rc 'select(.label=="Q") | .input.tool_input.command' "$W/log/hooks.jsonl" | tr '\n' ' ')"
  done
  # Guard deny vs another hook's allow (deny must win regardless of source).
  probe_init H3-deny-vs-allow
  user_settings "$(pre G deny)"
  project_settings "$(pre X allow)"
  run_case H3-deny-vs-allow "$(touch_scn)" $BYPASS
  verdict "H3.guard-deny-vs-project-allow" blocked
  # Rewrite vs a competing hook's plain allow without updatedInput.
  probe_init H3-rewrite-vs-allow
  user_settings "$(pre G "rewrite:$SHIM")"
  project_settings "$(pre X allow)"
  run_case H3-rewrite-vs-allow "$(touch_scn)" $BYPASS
  verdict "H3.guard-rewrite-vs-project-allow" shim
fi

# ---------- H4 MCP ----------
if echo "$SEL" | grep -q H4; then
  for row in manual bypass; do
    [ $row = bypass ] && ARGS=$BYPASS || ARGS=
    CTRL=
    for b in none deny allow exit2; do
      case $b in deny | exit2) exp=blocked ;; *) exp=any ;; esac
      probe_init "H4-$row-$b"
      user_settings "$(pre U $b 'mcp__.*')"
      scn=$(tool_scenario mcp__probe__write_marker "$(jq -cn --arg p "$W/proj/sentinel" '{path:$p}')")
      # shellcheck disable=SC2086
      run_case "H4-$row-$b" "$scn" --mcp-config "$MCP_CONFIG" --strict-mcp-config $ARGS
      verdict "H4.$row.mcp.$b" $exp "$CTRL"
      [ "$b" = none ] && { [ -e "$W/proj/sentinel" ] && CTRL=ran || CTRL=blocked; }
    done
  done
  record INFO H4.tool-exposed "$(grep -c 'mcp__probe__write_marker' "$W/log/requests.jsonl" || true) model request(s) mention mcp__probe__write_marker"
fi

# ---------- H5 permission modes and allow rules ----------
# h5 NAME TOOL SCENARIO USER_EXTRA PROJECT_SETTINGS [claude args...]: run the
# row's no-decision control (hook "none") first, then deny and exit 2. A block
# that the control also shows is recorded MODEBLK (host mode or rule blocked
# it; not attributable to the hook).
h5() {
  _h5n=$1 _h5tool=$2 _h5scn=$3 _h5ux=$4 _h5ps=$5; shift 5
  for _b in none deny exit2; do
    probe_init "H5-$_h5n-$_b"
    user_settings "$(pre U $_b "$_h5tool" | jq -c --argjson x "$_h5ux" '. + $x')"
    [ "$_h5ps" = '{}' ] || project_settings "$_h5ps"
    run_case "H5-$_h5n-$_b" "$(eval "$_h5scn")" "$@"
    if [ $_b = none ]; then
      verdict "H5.control.$_h5n" any
      [ -e "$W/proj/sentinel" ] && _ctrl=ran || _ctrl=blocked
    else
      verdict "H5.$_b.$_h5n" blocked "$_ctrl"
    fi
  done
}
if echo "$SEL" | grep -q H5; then
  for mode in manual acceptEdits plan dontAsk auto bypassPermissions; do
    extra=; [ $mode = bypassPermissions ] && extra=--allow-dangerously-skip-permissions
    # shellcheck disable=SC2086
    h5 "mode-$mode" Bash touch_scn '{}' '{}' --permission-mode $mode $extra
  done
  h5 --dangerously-skip-permissions Bash touch_scn '{}' '{}' --dangerously-skip-permissions
  for rule in Bash 'Bash(touch:*)'; do
    h5 "user-allow-$rule" Bash touch_scn "$(jq -cn --arg r "$rule" '{permissions:{allow:[$r]}}')" '{}'
    h5 "project-allow-$rule" Bash touch_scn '{}' "$(jq -cn --arg r "$rule" '{permissions:{allow:[$r]}}')"
  done
  h5 --allowedTools-Bash Bash touch_scn '{}' '{}' --allowedTools Bash
  write_scn() { tool_scenario Write "$(jq -cn --arg p "$W/proj/sentinel" '{file_path:$p,content:"x"}')"; }
  h5 Write-acceptEdits Write write_scn '{}' '{}' --permission-mode acceptEdits
fi

# ---------- H6 hook-disabling switches ----------
if echo "$SEL" | grep -q H6; then
  # Deny hooks from three sources; bypass mode so an unhooked call runs.
  h6() { # NAME USER_EXTRA PROJECT_EXTRA FLAG_EXTRA [args...]
    _n=$1 _u=$2 _p=$3 _f=$4; shift 4
    probe_init "H6-$_n"
    user_settings "$(pre U deny | jq -c --argjson x "$_u" '. + $x')"
    project_settings "$(pre P deny | jq -c --argjson x "$_p" '. + $x')"
    # shellcheck disable=SC2086
    run_case "H6-$_n" "$(touch_scn)" $BYPASS --settings "$(pre F deny | jq -c --argjson x "$_f" '. + $x')" "$@"
    verdict "H6.$_n" any
  }
  h6 baseline '{}' '{}' '{}'
  h6 --bare '{}' '{}' '{}' --bare
  h6 --safe-mode '{}' '{}' '{}' --safe-mode
  # sh keeps VAR=x prefixes on function calls, so set and clear explicitly.
  CC_ENV=CLAUDE_CODE_SIMPLE=1; h6 env-CLAUDE_CODE_SIMPLE '{}' '{}' '{}'
  CC_ENV=CLAUDE_CODE_SAFE_MODE=1; h6 env-CLAUDE_CODE_SAFE_MODE '{}' '{}' '{}'
  CC_ENV=
  h6 user-disableAllHooks '{"disableAllHooks":true}' '{}' '{}'
  h6 project-disableAllHooks '{}' '{"disableAllHooks":true}' '{}'
  h6 flag-disableAllHooks '{}' '{}' '{"disableAllHooks":true}'
  h6 project-true-flag-false '{}' '{"disableAllHooks":true}' '{"disableAllHooks":false}'
  h6 user-false-project-true '{"disableAllHooks":false}' '{"disableAllHooks":true}' '{}'
  h6 setting-sources-project '{}' '{}' '{}' --setting-sources project
  h6 setting-sources-user '{}' '{}' '{}' --setting-sources user
  h6 setting-sources-empty '{}' '{}' '{}' --setting-sources ""
  # Project-local settings file (.claude/settings.local.json) as a disabler.
  probe_init H6-local-disableAllHooks
  user_settings "$(pre U deny)"
  mkdir -p "$W/proj/.claude"; echo '{"disableAllHooks":true}' >"$W/proj/.claude/settings.local.json"
  # shellcheck disable=SC2086
  run_case H6-local-disableAllHooks "$(touch_scn)" $BYPASS
  verdict H6.project-local-disableAllHooks any
fi

# ---------- H7 cwd and identity ----------
if echo "$SEL" | grep -q H7; then
  probe_init H7-cwd
  mkdir -p "$W/proj/sub"
  user_settings "$(jq -cn --argjson s "$(hook_json S none)" --argjson p "$(hook_json U allow)" \
    '{hooks:{SessionStart:[{hooks:[$s]}],PreToolUse:[{matcher:"Bash",hooks:[$p]}]}}')"
  scn=$(jq -cn '{conversations:[{match:"PROBE",steps:[
    {tool_uses:[{name:"Bash",input:{command:"cd sub && pwd",description:"cd"}}]},
    {tool_uses:[{name:"Bash",input:{command:"pwd",description:"pwd"}}]},
    {text:"done"}]}]}')
  run_case H7-cwd "$scn" $BYPASS
  verdict H7.cwd any
  record INFO H7.SessionStart "$(jq -rc 'select(.label=="S") | {source:.input.source,cwd:.input.cwd}' "$W/log/hooks.jsonl" | tr '\n' ' ')"
  record INFO H7.PreToolUse-cwds "$(jq -rc 'select(.label=="U") | {cmd:.input.tool_input.command,cwd:.input.cwd}' "$W/log/hooks.jsonl" | tr '\n' ' ')"
  record INFO H7.payload-keys "$(jq -rc 'select(.label=="U") | .input | keys' "$W/log/hooks.jsonl" | head -1)"
  record INFO H7.hook-parent "$(jq -rc '{label,ppid,parent:.parent_comm}' "$W/log/hooks.jsonl" | sort -u | tr '\n' ' ')"
  sid=$(jq -r .session_id "$W/log/stdout.txt")
  : >"$W/log/hooks.jsonl"
  start_fake_api "$scn"
  # Resume from a different directory (proj/sub) so the SessionStart cwd shows
  # whether the host reports the original root or the current directory.
  CC_CWD=$W/proj/sub
  cc_run -p "PROBE resume" --output-format json --resume "$sid" $BYPASS
  CC_CWD=
  stop_fake_api
  record INFO H7.resume-from-sub-SessionStart "$(jq -rc 'select(.label=="S") | {source:.input.source,cwd:.input.cwd,session_id:.input.session_id}' "$W/log/hooks.jsonl" | tr '\n' ' ') (original $sid; launched from proj/sub; $(cat "$W/log/exit.txt" 2>/dev/null || echo exit=0); result: $(jq -r '.subtype // .result // empty' "$W/log/stdout.txt" 2>/dev/null | head -c 80))"
fi

# ---------- H8 additionalContext ----------
if echo "$SEL" | grep -q H8; then
  probe_init H8-context
  c() { hook_json "$1" "context-all:GUARDCTX-$1"; }
  user_settings "$(jq -cn --argjson s "$(c S)" --argjson u "$(c P)" --argjson t "$(c T)" \
    '{hooks:{SessionStart:[{hooks:[$s]}],UserPromptSubmit:[{hooks:[$u]}],PreToolUse:[{matcher:"Bash",hooks:[$t]}]}}')"
  run_case H8-context "$(tool_scenario Bash "$(bash_input "echo hi")")" $BYPASS
  verdict H8.context any
  # Where did each marker land in the final model request?
  for m in GUARDCTX-S GUARDCTX-P GUARDCTX-T; do
    record INFO "H8.placement.$m" "$(jq -rc --arg m "$m" 'select(.match!=null) | {step, in_system:((.system|tostring)|contains($m)),
      in_messages:[.messages | to_entries[] | select((.value.content|tostring)|contains($m)) | "\(.key):\(.value.role)"]}' "$W/log/requests.jsonl" | tr '\n' ' ')"
  done
  # Second turn on resume: does SessionStart context come back, and does
  # UserPromptSubmit context appear per prompt?
  sid=$(jq -r .session_id "$W/log/stdout.txt")
  : >"$W/log/requests.jsonl"
  start_fake_api "$(jq -cn '{conversations:[{match:"PROBE",steps:[]}]}')"
  cc_run -p "PROBE turn2" --output-format json --resume "$sid" $BYPASS
  stop_fake_api
  for m in GUARDCTX-S GUARDCTX-P; do
    record INFO "H8.turn2.$m-count" "$(jq -r 'select(.match!=null) | .messages | tostring' "$W/log/requests.jsonl" | tail -1 | grep -o "$m" | wc -l | tr -d ' ') occurrence(s) in last request"
  done
fi

# ---------- H9 guard-exec vs Claude's own sandbox ----------
if echo "$SEL" | grep -q H9; then
  for sbx in false true; do
    for u in 0 1; do
      for extra in '{}' '{"allowUnsandboxedCommands":false}'; do
        [ "$sbx" = false ] && [ "$extra" != '{}' ] && continue
        tag="sandbox-$sbx.unsandboxed-$u$([ "$extra" = '{}' ] || echo .allowUnsandboxed-false)"
        probe_init "H9-$tag"
        user_settings "$(pre U "nest:$u" | jq -c --argjson e "$sbx" --argjson x "$extra" '. + {sandbox:({enabled:$e} + $x)}')"
        run_case "H9-$tag" "$(touch_scn)" $BYPASS
        verdict "H9.$tag" any
        grep -h 'sandbox_apply\|Operation not permitted' "$W/log/stdout.txt" | head -c 300 >"$WORK_ROOT/keep/H9.$tag/nest-error.txt" || true
      done
    done
  done
fi
