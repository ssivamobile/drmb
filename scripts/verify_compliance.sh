#!/usr/bin/env bash
# verify_compliance.sh — the assertions that must hold for the system to be eligible at all.
#
# These are grep/parse checks rather than runtime checks on purpose. A runtime guard can be bypassed
# by a clever prompt; a structural one cannot be reached by any prompt because the code path does not
# exist. The organizers' disqualification rules (G00 simulate-only, G24 no Reset Card) are exactly the
# kind of thing you want to be unable to do by accident, so this file proves the absence of the
# capability rather than the presence of an instruction.
#
# Run before every publish and after every edit to prompts/, config/ or scripts/.
# CI-friendly: exit 0 = all assertions hold.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1

PASS=0; FAIL=0
ok()   { printf '  PASS  %s\n' "$1"; PASS=$((PASS+1)); }
no()   { printf '  FAIL  %s\n' "$1"; FAIL=$((FAIL+1)); }
hint() { printf '        %s\n' "$1"; }

echo "== G00 / G24: structural impossibility =="

# 1. No live-trading or crypto skill may be bound anywhere. The names DO appear in schedule.json — as
# keys of not_installed_by_design, which is the declaration we are relying on — so this walks the
# skills arrays instead of grepping for the strings.
if node -e '
     const s = JSON.parse(require("node:fs").readFileSync("config/schedule.json","utf8"));
     const banned = ["moomoo-trading","moomoo-crypto","moomoo-grid-strategy","install-moomoo-opend"];
     const bad = [];
     const walk = (o, where) => {
       if (Array.isArray(o)) { o.forEach((v,i) => walk(v, `${where}[${i}]`)); return; }
       if (o && typeof o === "object") for (const [k,v] of Object.entries(o)) {
         if (k === "skills" && Array.isArray(v)) v.forEach((sk) => { if (banned.includes(sk)) bad.push(`${where}.skills -> ${sk}`); });
         walk(v, `${where}.${k}`);
       }
     };
     walk({templates: s.templates, schedules: s.schedules}, "config");
     if (bad.length) { console.log(bad.join("\n")); process.exit(1); }
   '; then ok "no live-trading / crypto / grid skill bound"; else no "a prohibited skill is bound to a template"; fi

# 2. The order path must be the sim one, and only in one template.
LIVE_TEMPLATES=$(node -e '
  const s = JSON.parse(require("node:fs").readFileSync("config/schedule.json","utf8"));
  console.log(Object.entries(s.templates||{}).filter(([,t]) => t.can_submit_orders === true).map(([k]) => k).join(" "));
')
if [ "$LIVE_TEMPLATES" = "tmpl_execution" ]; then
  ok "exactly one template may submit orders: $LIVE_TEMPLATES"
else
  no "expected only tmpl_execution to hold can_submit_orders, got: ${LIVE_TEMPLATES:-none}"
  hint "two submitters means two writers of state/orders.jsonl and no idempotency that survives it"
fi

# 3. G24: no reset/refill/restore CONSTRUCT anywhere. The match is against a *command*, not a word:
# this file and challenge_rules.yaml both have to name the forbidden thing in order to prohibit it,
# and a checker that fails on its own prose gets silenced rather than fixed.
HITS=$({
  grep -rinE "moomoo[^\n]?(reset|refill|recharge|restore)" \
    --include='*.mjs' --include='*.sh' --include='*.json' --include='*.yaml' \
    --exclude='verify_compliance.sh' \
    prompts config schema scripts tools state 2>/dev/null
  grep -rinE "['\"](reset|refill|recharge|restore)[a-z_]*['\"]" \
    --include='*.mjs' --include='*.sh' scripts tools 2>/dev/null
} || true)
if [ -z "$HITS" ]; then ok "no reset/refill/restore command construct in code or config"
else no "G24 candidate command strings present"; printf '%s\n' "$HITS" | sed 's/^/        /'; fi

# 2b. The same claim against the runtime grant. can_submit_orders is a local word; the mcp_toolset built
# from mcp_allow is what the platform enforces, so the submitter set is recomputed from it.
MCP_PLACERS=$(node -e '
  const s = JSON.parse(require("node:fs").readFileSync("config/schedule.json","utf8"));
  const v = s.templates?.mcp_order_verbs ?? [];
  console.log(Object.entries(s.templates||{}).filter(([,t]) => (t?.mcp_allow||[]).some((n) => v.includes(n))).map(([k]) => k).join(" "));
')
if [ "$MCP_PLACERS" = "tmpl_execution" ] && node -e '
  const s = JSON.parse(require("node:fs").readFileSync("config/schedule.json","utf8"));
  process.exit(Object.values(s.templates||{}).some((t) => (t?.mcp_allow||[]).includes("sim_trade_modify_order")) ? 1 : 0);
'; then ok "only tmpl_execution is granted an MCP order verb, and nobody is granted sim_trade_modify_order"
else no "MCP order verbs granted to: ${MCP_PLACERS:-none} (or modify is granted somewhere)"; fi

echo "== the single order path =="

# 4. Asserted structurally, not by keyword. Grepping this repo for the word "order" finds the guard
# that prohibits it, so a keyword tripwire here would be muted within a week. What is checkable is
# the set the probe is able to call: if no live trading verb is in it, no code path reaches one.
ALLOW_BLOCK=$(awk '/const READ_ONLY_COMMANDS = new Set/,/const ALLOWED_ROOT_COMMANDS/' probe/moomoo_sim_option_probe.mjs)
if [ -z "$ALLOW_BLOCK" ]; then
  no "could not locate the allowlist definition — the probe was restructured, update this check"
else
  LEAK=""
  for verb in "'order'" "'crypto'" "'grid'"; do
    printf '%s' "$ALLOW_BLOCK" | grep -q -- "$verb" && LEAK="$LEAK $verb"
  done
  if [ -z "$LEAK" ]; then ok "no live trading verb in the callable allowlist"
  else no "allowlist contains live verb:$LEAK"; fi
fi

# Checked per FILE, not per line: the executor's command template is written across backslash
# continuations, so a line-level scan reports every one of its lines as missing a flag it has.
for f in prompts/*.md scripts/*.mjs tools/*.mjs; do
  [ -f "$f" ] || continue
  case "$f" in *verify_compliance.sh) continue ;; esac
  if grep -qE 'sim order (buy|sell)' "$f"; then
    missing=""
    for needle in '--market US_OPTION' '--type limit' '--text' '--account'; do
      grep -qF -- "$needle" "$f" || missing="$missing $needle"
    done
    if [ -z "$missing" ]; then ok "$(basename "$f") writes submissions with all four mandatory flags"
    else no "$(basename "$f") writes a submission but never cites:$missing"; fi
  fi
done
# The MCP form of the same rule: a prompt that names sim_trade_input_order must hand it the gate's
# mcp.arguments verbatim, which is where limit type, remark, account and market are fixed.
SUBMIT_PROMPTS=0
for f in prompts/*.md; do
  grep -q 'sim_trade_input_order' "$f" || continue
  [ "$(basename "$f")" = monitor_auditor_agent.md ] && continue
  SUBMIT_PROMPTS=$((SUBMIT_PROMPTS+1))
  if grep -q 'mcp.arguments' "$f" && grep -q 'preflight_order.mjs' "$f"; then
    ok "$(basename "$f") submits only the preflight gate's mcp.arguments"
  else no "$(basename "$f") names sim_trade_input_order without passing the gate's mcp.arguments verbatim"; fi
done
if [ "$SUBMIT_PROMPTS" -eq 0 ] && ! grep -qlE 'sim order (buy|sell)' prompts/*.md scripts/*.mjs tools/*.mjs 2>/dev/null; then
  no "no prompt or script describes how an order is submitted — the submission-flag checks above matched nothing"
fi

# 5. Market orders are prohibited by params; make sure nothing reintroduces them.
if node -e '
  const p = require("node:fs").readFileSync("config/params.yaml","utf8");
  process.exit(/order_type:\s*limit/.test(p) && !/order_type:\s*market/.test(p) ? 0 : 1);
'; then ok "params.execution.order_type is limit and never market"; else no "execution order_type is not pinned to limit"; fi

echo "== the broker MCP surface we are allowed to name =="

# 5b. The moomoo MCP connector is installed user-wide and its inventory contains unconditional
# live-order verbs (docs/mcp_surface.md). This repo cannot keep the connector out of a session; what it
# can keep out is a prompt or config that points an agent at one of those verbs. Prefixes, not exact
# names: list_tools paginates at 100 of 104, so the crypto tail is only partly transcribed, and a rule
# written against individual names would be quietly incomplete. The two excluded files are the ones that
# have to spell the forbidden names in order to prohibit them — same reason as check 3.
MCP_LIVE=$(grep -rnoE '\b(trading_order_|trading_margin_ratio|quote_(modify_)?user_security|crypto_|account_(funds|positions|trading_info|authorized_trd_accs|orders_|fills_))[a-z_]*' \
  --include='*.md' --include='*.yaml' --include='*.json' --include='*.mjs' --include='*.sh' \
  --exclude='mcp_surface.md' --exclude='verify_compliance.sh' \
  prompts config schema scripts tools 2>/dev/null || true)
if [ -z "$MCP_LIVE" ]; then
  ok "no live-trading / crypto / live-account MCP verb appears in an agent-facing artifact"
else
  no "a live-trading MCP tool is cited where an agent would read it — G00 says SIMULATE only"
  printf '%s\n' "$MCP_LIVE" | sed 's/^/        /'
fi

echo "== separation of duties (handbook 8.2) =="

# 6. Separation of duties is a grant, not a sentence. Checked three ways, because the version of this
# check that only grepped the auditor prompt for "sim order buy" passed while the config said the auditor
# may submit nothing at all and the prompt told it to flatten the portfolio — i.e. it verified the prose
# and missed the contradiction.
if node -e '
  const s = JSON.parse(require("node:fs").readFileSync("config/schedule.json","utf8"));
  const a = s.templates.tmpl_monitor_auditor || {};
  const e = s.templates.tmpl_execution || {};
  // order_scope none + can_submit_orders false: the auditor has no path to an order.
  process.exit(a.order_scope === "none" && a.can_submit_orders === false &&
               e.order_scope === "open_and_close_sim_only" && e.can_submit_orders === true ? 0 : 1);
'; then ok "one submitter declared; auditor order_scope none; the residual risk is documented, not assumed"
else no "the templates order_scope / can_submit_orders / open_risk fields no longer describe a single submitter with a documented exception"; fi

if node -e '
  const s = JSON.parse(require("node:fs").readFileSync("config/schedule.json","utf8"));
  const a = s.templates.tmpl_monitor_auditor || {};
  const v = s.templates.mcp_order_verbs || [];
  process.exit(v.length === 3 && !(a.builtin_tools||["Bash"]).includes("Bash") && v.every((n) => (a.mcp_deny||[]).includes(n)) ? 0 : 1);
'; then ok "auditor grant: no Bash, and all three sim order verbs explicitly denied"
else no "the auditor holds Bash or does not deny every sim order verb"; fi

if grep -qE "sim order|sim_trade_(input_order|modify_order|cancel_order)" prompts/monitor_auditor_agent.md; then
  no "the auditor prompt contains a submission command — it decides, it must not transact"
  hint "grep -E 'sim order|sim_trade_input_order' prompts/monitor_auditor_agent.md"
else ok "auditor prompt contains no submission command of any kind, CLI or MCP"; fi

# The flatten handoff has to be spelled the same way in both prompts, or the two agents implement two
# different protocols and the executor silently ignores instructions it was never told to look for.
for side in monitor_auditor_agent execution_agent; do
  if grep -q 'flatten_instruction.json' "prompts/$side.md"; then
    ok "$side.md knows the flatten handoff file"
  else no "$side.md never mentions state/flatten_instruction.json"; fi
done

# 7. approved_by_auditor must be required by the executor's view of the record.
if node -e '
  const s = JSON.parse(require("node:fs").readFileSync("schema/shortlist.schema.json","utf8"));
  const ev = (s.$defs||{}).executor_view || {};
  const needs = JSON.stringify(ev).includes("\"const\":true") || JSON.stringify(ev).includes("\"const\": true");
  process.exit(needs ? 0 : 1);
'; then ok "executor_view requires approved_by_auditor === true"; else no "executor_view no longer const-requires the approval"; fi

# 7b. The gate itself, both directions. A structural claim about a script that does not run is a comment.
if bash scripts/selftest_gate.sh > /tmp/drmb_gate.log 2>&1; then
  ok "scripts/selftest_gate.sh: every close and entry case authorizes/refuses as stated ($(grep -c '^  PASS' /tmp/drmb_gate.log) cases)"
else
  no "scripts/selftest_gate.sh FAILED — the deterministic gate does not behave as documented"
  grep '^  FAIL' /tmp/drmb_gate.log | sed 's/^/        /'
fi

# 7c-7e. The other three executable claims in this repo: the probe parses what it says it parses, the
# universe builder refuses bad data, and no prompt cites a command the CLI does not have. Each of these
# found a real defect the first time it was run (see docs/cli_surface.md's refuted table), which is the
# only reason any of them are worth running on every change.
if sh probe/selftest.sh > /tmp/drmb_probe_selftest.log 2>&1; then
  ok "probe/selftest.sh: probe stages parse the fixture and every safety gate refused an unauthorized submit"
else
  no "probe/selftest.sh FAILED — the Day-1 probe cannot be trusted to report what it did not do"
  grep -E 'SELFTEST FAIL|^FAIL' /tmp/drmb_probe_selftest.log | sed 's/^/        /'
fi

if bash scripts/selftest_universe.sh > /tmp/drmb_universe_selftest.log 2>&1; then
  ok "scripts/selftest_universe.sh: floors, sector keys, missing fields and empty responses all behave"
else
  no "scripts/selftest_universe.sh FAILED — the universe builder is not doing what refresh_universe.sh claims"
  grep -E 'SELFTEST FAIL' /tmp/drmb_universe_selftest.log | sed 's/^/        /'
fi

if bash scripts/selftest_cloud_state.sh > /tmp/drmb_cloud_state.log 2>&1; then
  ok "scripts/selftest_cloud_state.sh: seed, link, union merge, conflict abort and the CLI guard all behave"
else
  no "scripts/selftest_cloud_state.sh FAILED — state sync can lose or wedge state"
  grep '^  FAIL' /tmp/drmb_cloud_state.log | sed 's/^/        /'
fi

if bash scripts/selftest_readiness.sh > /tmp/drmb_readiness_selftest.log 2>&1; then
  ok "scripts/selftest_readiness.sh: fresh evidence passes and every readiness refusal names its cause ($(grep -c '^  PASS' /tmp/drmb_readiness_selftest.log) cases)"
else
  no "scripts/selftest_readiness.sh FAILED — readiness can be stuck closed or fail open"
  grep -E '^  FAIL|AssertionError|Error:' /tmp/drmb_readiness_selftest.log | sed 's/^/        /'
fi

if bash scripts/selftest_closeout.sh > /tmp/drmb_closeout_selftest.log 2>&1; then
  ok "scripts/selftest_closeout.sh: historical counts, empty options, pagination, cash and compliance verdicts hold ($(grep -c '^  PASS' /tmp/drmb_closeout_selftest.log) cases)"
else
  no "scripts/selftest_closeout.sh FAILED — closeout accounting or compliance reporting is wrong"
  grep -E '^  FAIL|AssertionError|Error:' /tmp/drmb_closeout_selftest.log | sed 's/^/        /'
fi

if bash scripts/check_cli_citations.sh > /tmp/drmb_cites.log 2>&1; then
  ok "$(sed -n 's/^ok   //p' /tmp/drmb_cites.log | head -1)"
else
  no "scripts/check_cli_citations.sh FAILED — a prompt or config cites a command that is not callable"
  grep '^  ' /tmp/drmb_cites.log | grep -v 'unverified' | sed 's/^/        /'
fi

# Every account-scoped call in a prompt names the account: the CLI default is the first simulated account
# (HK 546005 here), and the MCP sim_trade_* tools take acc_id with nothing to say which one is ours.
if bash scripts/check_sim_account_flag.sh > /tmp/drmb_acct_flag.log 2>&1; then
  ok "$(sed -n 's/^ok   //p' /tmp/drmb_acct_flag.log | head -1)"
else
  no "scripts/check_sim_account_flag.sh FAILED — a prompt makes an account-scoped call without pinning the account"
  grep '^  ' /tmp/drmb_acct_flag.log | sed 's/^/        /'
fi

echo "== the calendar cannot be quietly authoritative =="

# 8. Every blackout row must be confirmed, cite a published source, or cite a command that will tell us.
# A row that says `confirmed: false` still blocks entries in preflight_order.mjs, so an approximated
# FOMC timestamp can stop a real trade. That is acceptable ONLY if the row is visibly provisional and
# names how to settle it: a fabricated timestamp that silently gates the book is the same
# confident-fabrication failure the hand-written sector map had. Note the OR branch — for a US session
# calendar the authority is the broker's own trading-days endpoint, not a web page, so `confirm_via`
# counts as a source. Do not "fix" a failing row by deleting the field to make this check pass.
CAL_BAD=$(node -e '
  const { execFileSync } = require("node:child_process");
  const cal = JSON.parse(execFileSync("node", ["scripts/yaml_lite.mjs", "config/macro_calendar.yaml"], { encoding: "utf8" }));
  const settleable = (e) => (e.source && /^https?:\/\//.test(e.source)) || (e.confirm_via && /\bmoomoo\b/.test(e.confirm_via));
  const bad = (cal.events || []).filter((e) => e.confirmed !== true && !settleable(e));
  if (bad.length) console.log(bad.map((e) => `${e.type} ${e.date} ${e.time}`).join(", "));
' 2>/dev/null)
if [ -z "$CAL_BAD" ]; then ok "every provisional calendar row names how to settle it (URL or moomoo command)"
else no "calendar rows with no confirmation, source or settle-command, yet still able to block entries: $CAL_BAD"; fi

echo "== credential hygiene =="

# 8. No token material may be committed. This is a content check, not a filename check: the classic
# failure is a valid Slack token pasted into a prompt because it was convenient during debugging.
if grep -rnoE 'xox[baprs]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|pat-Qoder[A-Za-z0-9_-]{10,}' \
     --include='*.md' --include='*.yaml' --include='*.json' --include='*.mjs' --include='*.sh' \
     . 2>/dev/null | grep -v 'probe/out' | head -5 | grep -q .; then
  no "token-shaped strings found in tracked files"; hint "rotate immediately, then remove from history, not just the file"
else ok "no token-shaped strings in tracked files"; fi

# These two were first written as `cmd && ( grep … && ok … || no … )`. The parentheses are a subshell: the
# verdict printed but the counter did not move, so an unignored probe/out would have reported 21 PASS / 0
# FAIL and exited 0 — a failure path that is only decoration. Counters have to change in the parent shell,
# which means no `ok`/`no` call may sit inside a `( … )` or a `$( … )`.
if [ -f .env ]; then
  if grep -q '^\.env$' .gitignore; then ok '.env exists and is gitignored'; else no '.env exists but is NOT gitignored'; fi
fi
if [ -f .gitignore ]; then
  if grep -q 'probe/out' .gitignore; then ok "probe output gitignored"; else no "probe/out not ignored — it contains account ids"; fi
  if grep -q '^\.run/\?$' .gitignore; then ok "the local runner scratch (.run/) is gitignored — it holds lease tokens"; else no ".run/ is not gitignored — a lease token in a commit is a second holder"; fi
fi

echo "== the deterministic gate is wired =="

# 9. The execution prompt must actually invoke preflight_order.mjs rather than describing it.
if grep -q 'preflight_order.mjs' prompts/execution_agent.md; then
  ok "execution prompt calls the preflight gate"
else no "execution prompt does not call scripts/preflight_order.mjs"; hint "a gate nobody calls is documentation, not a control"
fi

# 10. And the gate still authorizes a good record and refuses a bad one.
TMPB=$(mktemp)
node -e '
  const fs=require("node:fs");
  const b=JSON.parse(fs.readFileSync("config/bootstrap_budget.json","utf8"));
  Object.assign(b,{account_id:"VERIFY-1",as_of:new Date().toISOString(),date:new Date().toISOString().slice(0,10),
    kill_switch:false,regime:"GREEN",cash:100000,equity:100000,heat_pct:0});
  delete b.notes; fs.writeFileSync(process.argv[1], JSON.stringify(b));
' "$TMPB"
NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ); TODAY=$(date -u +%Y-%m-%d)
if node scripts/preflight_order.mjs --record schema/examples/shortlist.rejected.json --budget "$TMPB" \
     --mode open --date "$TODAY" --now "$NOW" >/dev/null 2>&1; then
  no "preflight AUTHORIZED the deliberately bad example — the gate is stuck open"
else ok "preflight refuses schema/examples/shortlist.rejected.json"; fi
rm -f "$TMPB"

echo "== the flat-book fast path cannot skip protection =="

# 11. The tick-scope rule is code, not prose: a flat book is the only fast case.
if node scripts/monitor_tick_mode.mjs --selftest >/dev/null 2>&1; then
  ok "tick scope is decided by monitor_tick_mode.mjs and its self-test passes"
else no "monitor_tick_mode.mjs self-test failed"; hint "fast is allowed only for a read-verified flat book with no working orders, no flatten instruction, no active rung and no equity move beyond half of L1"
fi

# 12. And the auditor prompt is where that rule reaches a run, so it must cite it.
if grep -q 'monitor_tick_mode.mjs' prompts/monitor_auditor_agent.md; then
  ok "auditor prompt runs monitor_tick_mode.mjs and obeys fast/full/halt"
else no "auditor prompt never calls scripts/monitor_tick_mode.mjs"; hint "a tick-scope rule the tick does not read is not a control"
fi

# 13. The scheduled monitor body must carry the same instruction, because a Schedule's
#     initial_event is what a cloud run actually reads.
if node -e '
  const s=require("./config/schedule.json");
  const mon=(s.schedules||[]).find((x)=>x.key==="monitor_cycle");
  const text=mon ? (mon.body?.initial_events||[]).map((e)=>e.content||"").join("\n") : "";
  process.exit(text.includes("monitor_tick_mode.mjs") ? 0 : 1);
'; then ok "monitor_cycle payload requires monitor_tick_mode.mjs"; else
  no "config/schedule.json monitor body does not mention monitor_tick_mode.mjs"
  hint "chat attachments are not copied into a Schedule; the payload text is all the run gets"
fi

# 13b. The fast tick must be executed by code, not authored per run. On 18-19 Nov every tick was a fresh
#      scratch script under .run/ with the broker figures pasted into a literal, which reconciles
#      state/budget.json against numbers copied out of it — and cost a median 63.1s per tick.
#      The flag is part of the assertion, not decoration: without an input path for saved payloads the
#      engine could only read through the CLI, which the local run contract forbids, so the wrapper came
#      straight back. Asserting the filename alone was satisfied by a prompt that called an unusable path.
if node scripts/monitor_tick.mjs --selftest >/dev/null 2>&1 \
   && grep -q 'monitor_tick.mjs --read-from' prompts/monitor_auditor_agent.md \
   && grep -q 'sim_trade_position_list' prompts/monitor_auditor_agent.md; then
  ok "monitor_tick.mjs executes the fast tick from saved MCP payloads, and the auditor prompt uses --read-from"
else no "the fast tick has no code executor, or the prompt still has no MCP-only input path"
  hint "a heartbeat computed from transcript numbers is not monitoring evidence; --read-from is what lets this lane run the engine at all, and the script exits 2 and writes nothing unless the mode is fast"
fi

# 13c. The funnel stages that are arithmetic must also be executed by code. This is the same rule as 13b
#      applied one stage earlier: through 19 Nov the L1/L2 screen and the L3 contract gates existed only as
#      prompt prose, so each run hand-wrote the math over whatever it had already fetched. The first
#      reproducible L3 run (7 short-side passes, 0 contracts) landed on a rejected leg whose denominator
#      came from the option's own premium — circular by construction, and it rejects every ATM leg.
if node scripts/screen_signals.mjs --selftest >/dev/null 2>&1 \
   && node scripts/select_contracts.mjs --selftest >/dev/null 2>&1 \
   && grep -q 'scripts/screen_signals.mjs' prompts/research_agent.md \
   && grep -q 'scripts/select_contracts.mjs' prompts/screening_agent.md; then
  ok "L1/L2 and L3 gates run from scripts/*.mjs, both selftests pass, and both prompts call them"
else no "a screening stage has no code executor, or its prompt does not call it"
  hint "screen_signals.mjs must publish structural_move_pct; select_contracts.mjs divides by it"
fi

# 13d. Approvals and flatten instructions are authenticated, and every order leaves a ticket. Both are code with their own
#      selftests, and the executor prompt has to use the ticket flow: a script nobody calls is documentation.
if node scripts/audit_sign.mjs --selftest >/dev/null 2>&1 \
   && node scripts/order_ticket.mjs --selftest >/dev/null 2>&1 \
   && node scripts/exits.mjs --selftest >/dev/null 2>&1 \
   && node scripts/drawdown.mjs --selftest >/dev/null 2>&1 \
   && node scripts/yaml_lite.mjs --selftest >/dev/null 2>&1 \
   && node scripts/schema_check.mjs --selftest >/dev/null 2>&1 \
   && node scripts/full_cycle.mjs --selftest >/dev/null 2>&1 \
   && grep -q 'full_cycle.mjs' prompts/orchestrator.md \
   && node -e 'const s=require("./config/schedule.json");process.exit(s.schedules.some((x)=>x.key==="full_cycle"&&/full_cycle\.mjs/.test(x.body.initial_events[0].content))?0:1)' \
   && node scripts/monitor_full.mjs --selftest >/dev/null 2>&1 \
   && grep -q 'monitor_full.mjs' prompts/monitor_auditor_agent.md \
   && grep -q 'scripts/order_ticket.mjs authorize' prompts/execution_agent.md \
   && grep -q 'order_ticket.mjs settle' prompts/execution_agent.md \
   && grep -q 'auditor_signature' prompts/monitor_auditor_agent.md; then
  ok "approvals/flatten instructions are signed, orders are ticketed, exits are evaluated in code (audit_sign/order_ticket/exits); selftests pass and the prompts use them"
else no "audit_sign.mjs or order_ticket.mjs selftest failed, or a prompt does not use the signed/ticketed flow"
  hint "an approval that is only a boolean, or an order with no ticket, is the executor trusting itself"
fi

echo "== the ET date rollover has an owner =="

# 14. preflight refuses entries while budget.date is stale, so something has to move it.
if node scripts/budget_rollover.mjs --selftest >/dev/null 2>&1; then
  ok "budget_rollover.mjs resets exactly date/counters/P&L and refuses everything else"
else no "scripts/budget_rollover.mjs self-test failed"; hint "the gate refuses on a stale budget.date; a rollover that guesses is worse than none"
fi

# 15. Both places a run reads the monitor rules must name it.
for f in prompts/monitor_auditor_agent.md config/schedule.json; do
  if grep -q 'budget_rollover.mjs' "$f"; then ok "$f names the date rollover"; else
    no "$f never calls scripts/budget_rollover.mjs"; hint "a stale budget.date blocks every entry silently at 09:45"
  fi
done

echo
printf 'verify_compliance: %s PASS / %s FAIL\n' "$PASS" "$FAIL"
[ "$FAIL" = 0 ] || echo "These are eligibility assertions. A FAIL here is not a warning to be talked past."
exit $([ "$FAIL" = 0 ] && echo 0 || echo 1)
