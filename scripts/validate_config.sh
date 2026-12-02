#!/usr/bin/env bash
# validate_config.sh — parse every config artifact and prove the repo does not point at anything
# that does not exist. Run before Day 1 and after every edit to config/, schema/ or prompts/.
#
# Three classes of failure this catches, all of which actually occurred while writing this repo:
#   1. YAML that will not parse. A flow mapping `{ url: https://x }` dies because a plain scalar may
#      not contain ':' inside flow context, and a bare `08:30` dies for a similar reason. The broker
#      never tells you; the agent only fails at 08:30 on the first trading day.
#   2. JSON that will not parse, including a typo'd `"type": ["string","null"]`.
#   3. A dangling reference: a prompt that cites scripts/preflight_order.mjs which was never written.
#      An agent cannot read a file it is told to read, and its failure looks like a model problem.
#   4. Threshold drift between config/params.yaml and schema/shortlist.schema.json, which is the one
#      numeric coupling the safety design depends on: the schema bakes in the bounds so a proposal
#      can be rejected before an order call is built. If the two disagree, the looser one wins in
#      practice and the guard is silently gone.
set -uo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1
FAIL=0
ok()   { printf '  ok   %s\n' "$1"; }
bad()  { printf '  FAIL %s\n' "$1"; FAIL=1; }
note() { printf '  note %s\n' "$1"; }

command -v node >/dev/null 2>&1 || { echo "node is required (YAML via scripts/yaml_lite.mjs, JSON, structural checks)"; exit 2; }

echo "== YAML parses =="
found_yaml=0
while IFS= read -r f; do
  found_yaml=1
  if err=$(node scripts/validate_config_checks.mjs parse "$f" 2>&1); then
    ok "$f"
  else
    bad "$f -> ${err%%$'\n'*}"
  fi
done < <(find config -name '*.yaml' -o -name '*.yml' | sort)
[ "$found_yaml" = 1 ] || note "no YAML files under config/"

echo "== JSON parses =="
for f in $(find . -name '*.json' -not -path './probe/out/*' -not -path './.run/*' -not -path './node_modules/*' -not -path './.git/*' | sort); do
  if err=$(node -e 'JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8"))' "$f" 2>&1); then
    ok "$f"
  else
    bad "$f -> ${err%%$'\n'*}"
  fi
done

echo "== every \$ref inside a schema resolves =="
for f in schema/*.json; do
  miss=$(node -e '
    const fs = require("node:fs");
    const s = process.argv[1];
    const doc = JSON.parse(fs.readFileSync(s, "utf8"));
    const want = new Set();
    (function walk(o) {
      if (Array.isArray(o)) return o.forEach(walk);
      if (o && typeof o === "object") {
        if (typeof o.$ref === "string" && o.$ref.startsWith("#/")) want.add(o.$ref.slice(2));
        Object.values(o).forEach(walk);
      }
    })(doc);
    const missing = [...want].filter((p) => {
      const parts = p.split("/").map((x) => x.replace(/~1/g, "/").replace(/~0/g, "~"));
      let cur = doc;
      for (const k of parts) { if (cur == null || !(k in cur)) return true; cur = cur[k]; }
      return false;
    });
    if (missing.length) console.log(missing.join(", "));
  ' "$f")
  [ -z "$miss" ] && ok "$f" || bad "$f -> unresolved $miss"
done

echo "== threshold coupling: params.yaml vs shortlist.schema.json =="
# The schema is the last line of defence before an order call is built: it encodes the numeric gates
# so a proposal that violates them fails validation rather than reaching the broker. That only works
# if the encoded numbers ARE the config's numbers. Both files are parsed as trees and compared field
# by field, because a regex over YAML is exactly the kind of thing that quietly passes.
if node scripts/validate_config_checks.mjs coupling 2>&1; then :; else FAIL=1; fi

echo "== every params.yaml#<key> citation resolves to a real parameter =="
# AGENTS.md makes params.yaml the only place a threshold may be written, and tells prompts to cite rather
# than restate. A citation to a key that does not exist is that rule failing open: the agent reads a key
# naming an amber IV band that was renamed, finds nothing, and picks a number itself — quietly, with no
# validator involved. (Deliberately not written as a backticked dotted path: the section below treats every
# such token as a citation, and an example is not one.)
CITED_KEYS=$(grep -rhoE 'params\.yaml#[A-Za-z0-9_.]+' config schema prompts scripts tools docs README.md AGENTS.md 2>/dev/null \
             | sed 's/^params\.yaml#//; s/[.]*$//' | sort -u)
if [ -z "$CITED_KEYS" ]; then
  note "no params.yaml#<key> citations found"
fi
for key in $CITED_KEYS; do
  [ -z "$key" ] && continue
  if node scripts/validate_config_checks.mjs key "$key" 2>/dev/null; then
    ok "params.yaml#$key"
  else
    bad "params.yaml#$key cites no parameter (renamed or deleted — the reader will improvise it)"
  fi
done

echo "== monitoring cadence agrees with the heartbeat ceiling =="
if node scripts/validate_config_checks.mjs cadence; then :; else FAIL=1; fi

echo "== provenance: the example stamp equals the real revisions =="
# schema/examples/* and every decisions.jsonl line carry params@ rules@ universe@ macro@. If those tokens
# are free text, the README's "a judge can attribute any trade to the exact parameter set" is a claim about
# a string nobody checks, and a revision bumped without the examples going stale is the same lie.
WANT=$(printf '%s %s %s %s' \
  "$(sed -nE 's/^[[:space:]]*revision:[[:space:]]*"([^"]*)".*/\1/p' config/params.yaml | head -1)" \
  "$(sed -nE 's/^[[:space:]]*revision:[[:space:]]*"([^"]*)".*/\1/p' config/challenge_rules.yaml | head -1)" \
  "$(sed -nE 's/^[[:space:]]*revision:[[:space:]]*"([^"]*)".*/\1/p' config/universe.yaml | head -1)" \
  "$(sed -nE 's/^[[:space:]]*revision:[[:space:]]*"([^"]*)".*/\1/p' config/macro_calendar.yaml | head -1)")
for f in schema/examples/shortlist.approved.json schema/examples/shortlist.rejected.json; do
  if node -e '
    const fs = require("node:fs");
    const got  = JSON.parse(fs.readFileSync(process.argv[1], "utf8")).config_version;
    const want = process.argv[2];
    if (typeof got !== "string" || got.trim() === "") { console.log("        config_version is absent"); process.exit(1); }
    if (got.split(" ").length !== 4) { console.log(`        "${got}" is not the four-part stamp`); process.exit(1); }
    if (got !== want) { console.log(`        example says "${got}"`); console.log(`        configs say "${want}"`); process.exit(1); }
  ' "$f" "$WANT"; then ok "$(basename "$f") == $WANT"; else bad "$(basename "$f") carries a stale or malformed config_version"; fi
done

echo "== every bare params key citation resolves to a real parameter =="
# The check above resolves `params.yaml#<key>`. It would have passed this repo unchanged while four prompts
# cited keys as a bare dotted path inside backticks (`sizing.contracts.min`), which is how prompts actually
# write them — so the rule "prompts cite, they do not restate" was only half enforced, and a renamed key in
# the common form was still invisible. Same failure mode, same consequence: the agent finds nothing and
# picks a number. A token is treated as a citation only when its first segment is a real top-level section of
# params.yaml, which keeps budget.date and state/budget.json out of it; ranges like
# `contract.dte.min_at_entry..max_at_entry` resolve on both ends.
if node scripts/validate_config_checks.mjs bare 2>&1; then :; else FAIL=1; fi

echo "== no dangling internal references =="
# Collect every repo-relative path cited by the human-facing artifacts, then check it exists.
# Directories and runtime-created files are allowed to be absent, so they are matched as prefixes and
# reported once rather than as errors — otherwise the first run would "fail" before it could create
# state/candidates.jsonl.
# config/auditor_pubkey.json is OPERATOR-CREATED (scripts/audit_sign.mjs keygen; the private half must never be here), so
# it is absent from a fresh checkout by design. Its absence is not silent: preflight_order.mjs refuses every entry without it
# and selftest_gate.sh asserts that refusal, so listing it here cannot make a missing key look like a working control.
RUNTIME_OK='^((state|reports|config/members)/|config/auditor_pubkey\.json$)'
while IFS= read -r ref; do
  [ -z "$ref" ] && continue
  path=${ref%/}
  if printf '%s' "$path" | grep -Eq "$RUNTIME_OK"; then
    [ -e "$path" ] || note "runtime path not yet created: $path"
    continue
  fi
  # Strip any glob suffix before testing.
  plain=$(printf '%s' "$path" | sed 's/[*?].*$//')
  [ -z "$plain" ] && continue
  if [ -e "$plain" ]; then :; else bad "cited but missing: $path"; fi
done < <(
  grep -rhoE '(config|schema|prompts|scripts|tools|docs|state|reports|probe)/[A-Za-z0-9_./-]+\.(yaml|yml|json|md|sh|mjs|txt|jsonl)' \
    config schema prompts scripts tools docs state README.md AGENTS.md 2>/dev/null \
    | sed 's/[.,)]*$//' | sort -u
)

echo "== prohibited capability stays out of the config =="
# Parse schedule.json and walk the actual skills arrays. Grepping the file would flag the
# not_installed_by_design declarations, which is the opposite of what we want to catch: a forbidden
# skill that has been ADDED to a template.
if node -e '
const s = JSON.parse(require("node:fs").readFileSync("config/schedule.json", "utf8"));
const forbidden = ["moomoo-trading", "moomoo-crypto", "moomoo-grid-strategy", "install-moomoo-opend"];
const hits = [];
const walk = (o, where) => {
  if (Array.isArray(o)) { o.forEach((v, i) => walk(v, `${where}[${i}]`)); return; }
  if (o && typeof o === "object") {
    for (const [k, v] of Object.entries(o)) {
      if (typeof v === "string" && forbidden.includes(v) && k !== "_note") hits.push(`${where}.${k} = ${v}`);
      walk(v, `${where}.${k}`);
    }
  }
};
walk(s.templates ?? {}, "templates");
walk(s.schedules ?? {}, "schedules");
if (s.not_installed_by_design) for (const f of forbidden) {
  if (!(f in s.not_installed_by_design)) console.log(`  note ${f} is no longer declared in not_installed_by_design`);
}
if (hits.length) { console.log(hits.map((h) => "  FAIL forbidden skill bound: " + h).join("\n")); process.exit(1); }
console.log("  ok   no forbidden skill is bound to any template or schedule");
'; then :; else FAIL=1; fi

echo "== order capability, the flag, and the residual risk are all stated =="
# Skill grants are per-SKILL, not per-verb: moomoo-sim-trading is the skill that reads live positions and
# the skill that submits orders. The auditor needs the first and must not have the second, so this repo
# cannot make that separation purely structural. What it CAN do is (a) keep exactly one template declared
# as a submitter, (b) refuse to let any non-submitter claim the flag is verified without evidence, and
# (c) hold the compensating controls that do not depend on the flag. A check that demanded "no
# non-submitter may hold the skill" would either fail the design or be silenced; this one demands the
# risk be written down and settled on Day 1.
if node -e '
const fs = require("node:fs");
const s = JSON.parse(fs.readFileSync("config/schedule.json", "utf8"));
const bad = [];
const note = [];
const submitters = [];
const paper = s.paper_account;
if (paper?.account_id !== "2037813" || paper.account_kind !== "SIMULATE" || Number(paper.account_type) !== 1 || paper.market_id !== 100) bad.push("paper_account must pin SIMULATE account 2037813/type 1/market 100; another account is never permitted");
const stateRepo = s.state_repository;
if (stateRepo?.name !== "drmb-state-2037813" || stateRepo.url !== "https://github.com/ssivamobile/drmb-state-2037813" || stateRepo.mount_path !== "/data/workspace/drmb-state-2037813") bad.push("state_repository must pin the isolated drmb-state-2037813 repository and mount path");
const budget = JSON.parse(fs.readFileSync("config/bootstrap_budget.json", "utf8"));
if (paper && (budget.account_id !== paper.account_id || budget.account_kind !== paper.account_kind)) bad.push("bootstrap must match the approved paper_account policy");
if (budget.kill_switch !== true || budget.equity !== 0 || budget.cash !== 0) bad.push("bootstrap must be entries-blocked and unobserved");
if (fs.existsSync("state/budget.json")) {
  const live = JSON.parse(fs.readFileSync("state/budget.json", "utf8"));
  if (live.account_id !== paper.account_id || live.account_kind !== paper.account_kind) bad.push("live budget must match the approved paper_account policy");
}
const verbs = s.templates?.mcp_order_verbs ?? [];
for (const [id, t] of Object.entries(s.templates ?? {})) {
  if (!t || typeof t !== "object" || !t.prompt_file) continue;
  const skills = t.skills ?? [];
  const canTrade = skills.includes("moomoo-sim-trading") || (t.mcp_allow ?? []).some((v) => verbs.includes(v));
  if (t.can_submit_orders === true) submitters.push(id);
  if (t.can_submit_orders === true && !canTrade) bad.push(`${id}: can_submit_orders=true but lacks the skill to do it`);
  if (t.can_submit_orders === false && canTrade) {
    const r = t.open_risk;
    if (!r) bad.push(`${id}: holds an order-capable skill while declared non-submitting, with no open_risk block — the separation rests on an unverified platform flag and nobody wrote that down`);
    else {
      if (!r.day1_verification || !/console|verify|confirm/i.test(r.day1_verification)) bad.push(`${id}: open_risk has no concrete day1_verification step`);
      if (r.status === "verified") bad.push(`${id}: open_risk.status says verified — that claim needs the console evidence attached, and until then it is an assumption. Set it to unverified or cite the confirmation.`);
      if (!Array.isArray(r.mitigations_that_do_not_rely_on_the_flag) || r.mitigations_that_do_not_rely_on_the_flag.length < 2) bad.push(`${id}: open_risk lists fewer than two compensating controls`);
      else note.push(`${id}: residual risk documented (${r.status ?? "unverified"})`);
    }
  }
}
if (submitters.length !== 1) bad.push(`expected exactly one template with can_submit_orders=true, got ${submitters.length ? submitters.join(", ") : "none"}`);
if (bad.length) { console.log(bad.map((b) => "  FAIL " + b).join("\n")); process.exit(1); }
console.log("  ok   one submitter; every order-capable non-submitter documents the residual risk and its controls");
for (const n of note) console.log("  note " + n);
'; then :; else FAIL=1; fi

echo "== MCP grants: the runtime control agrees with the declaration =="
# can_submit_orders is a local word; the mcp_toolset built from mcp_allow/mcp_deny is what the platform
# enforces. These checks make the two impossible to disagree, and make a deny the default for every verb
# that is not the single submitter's.
if node -e '
const s = JSON.parse(require("node:fs").readFileSync("config/schedule.json", "utf8"));
const T = s.templates ?? {};
const bad = [];
const verbs = T.mcp_order_verbs;
const need = ["sim_trade_input_order", "sim_trade_cancel_order", "sim_trade_modify_order"];
if (!Array.isArray(verbs) || need.some((v) => !verbs.includes(v))) bad.push("templates.mcp_order_verbs must list input, cancel and modify");
const V = Array.isArray(verbs) ? verbs : need;
const BUILTIN = ["Bash", "Read", "Write", "Edit", "Glob", "Grep", "WebFetch", "WebSearch", "DeliverArtifacts"];
const nameOk = (n) => /^(quote_[a-z_]+|sim_trade_[a-z_]+|news_search)$/.test(n) && !/^quote_(modify_)?user_security/.test(n);
if (T.mcp_server?.name !== "moomoo" || !/^https:\/\//.test(T.mcp_server?.url ?? "")) bad.push("templates.mcp_server must be named moomoo with an https url");
const ts = Object.entries(T).filter(([, t]) => t && typeof t === "object" && t.prompt_file);
const placers = [];
const coords = [];
for (const [id, t] of ts) {
  const allow = t.mcp_allow, deny = t.mcp_deny, bt = t.builtin_tools;
  if (t.transport !== "mcp") bad.push(`${id}: transport must be mcp`);
  if (!Array.isArray(allow) || !Array.isArray(deny) || !Array.isArray(bt)) { bad.push(`${id}: mcp_allow, mcp_deny and builtin_tools must all be arrays`); continue; }
  if (allow.length + deny.length > 64) bad.push(`${id}: more than 64 mcp_toolset configs`);
  for (const n of [...allow, ...deny]) if (!nameOk(n)) bad.push(`${id}: ${n} is outside the sim_trade_* / read-only quote_* scope`);
  for (const n of allow) if (deny.includes(n)) bad.push(`${id}: ${n} is both allowed and denied`);
  for (const n of bt) if (!BUILTIN.includes(n)) bad.push(`${id}: unknown builtin tool ${n}`);
  if ((t.skills ?? []).length) bad.push(`${id}: skills must be empty when transport is mcp (a skill is a second, ungranted route)`);
  if (allow.includes("sim_trade_modify_order")) bad.push(`${id}: sim_trade_modify_order changes price without passing the gate`);
  if (!deny.includes("sim_trade_modify_order")) bad.push(`${id}: sim_trade_modify_order must be in mcp_deny`);
  if (allow.includes("sim_trade_input_order")) placers.push(id);
  const holds = allow.filter((n) => V.includes(n));
  if (t.can_submit_orders !== true) {
    if (holds.length) bad.push(`${id}: declared non-submitting but mcp_allow holds ${holds.join(", ")}`);
    const missing = V.filter((n) => !deny.includes(n));
    if (missing.length) bad.push(`${id}: non-submitter must deny ${missing.join(", ")} explicitly`);
  } else if (!allow.includes("sim_trade_input_order")) bad.push(`${id}: can_submit_orders=true but mcp_allow lacks sim_trade_input_order`);
  if (t.role === "coordinator") coords.push(id);
  else if (t.role !== "child") bad.push(`${id}: role must be coordinator or child`);
}
if (placers.length !== 1 || placers[0] !== "tmpl_execution") bad.push(`exactly tmpl_execution may allow sim_trade_input_order, got ${placers.join(", ") || "none"}`);
const aud = T.tmpl_monitor_auditor;
if (!aud) bad.push("tmpl_monitor_auditor is missing");
else {
  if ((aud.builtin_tools ?? []).includes("Bash")) bad.push("tmpl_monitor_auditor: Bash is a route to a CLI, curl and GH_TOKEN; the auditor must not hold it");
  if (!aud.open_risk || aud.open_risk.status === "verified" && !aud.open_risk.evidence) bad.push("tmpl_monitor_auditor: open_risk must exist and stay unverified until evidence is attached");
}
if (coords.length !== 1) bad.push(`expected exactly one coordinator, got ${coords.join(", ") || "none"}`);
else {
  const c = T[coords[0]];
  const kids = c.multiagent?.agents ?? [];
  const children = ts.filter(([, t]) => t.role === "child").map(([id]) => id);
  for (const k of kids) if (!children.includes(k)) bad.push(`${coords[0]}.multiagent.agents names ${k}, which is not a child template`);
  for (const k of children) if (!kids.includes(k)) bad.push(`child ${k} is not reachable from ${coords[0]}.multiagent.agents`);
  if (kids.length > 20) bad.push("multiagent roster exceeds 20 agents");
  for (const sc of s.schedules ?? []) {
    if (sc.template_id !== coords[0] || sc.body?.template_id !== coords[0]) bad.push(`schedules[${sc.key}] must target the coordinator ${coords[0]}`);
    if (!/cloud_state\.sh pull/.test(sc.body?.initial_events?.[0]?.content ?? "")) bad.push(`schedules[${sc.key}] does not start with scripts/cloud_state.sh pull`);
  }
}
for (const r of s.cloud_runtime?.open_risks ?? []) if (r.status === "verified" && !r.evidence) bad.push(`cloud_runtime risk marked verified without evidence: ${r.risk.slice(0, 60)}`);
if (bad.length) { console.log(bad.map((b) => "  FAIL " + b).join("\n")); process.exit(1); }
console.log(`  ok   ${ts.length} templates: deny-by-default MCP grants, one placer (tmpl_execution), auditor without Bash, every schedule via the coordinator`);
'; then :; else FAIL=1; fi

echo "== schedule inventory parsing fails closed =="
if node <<'NODE'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const script = fs.readFileSync('scripts/apply_schedules.sh', 'utf8');
const match = script.match(/printf '%s' "\$EXISTING" \| node -e '([\s\S]*?)' \|\|/);
assert.ok(match, 'schedule inventory parser must be present');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'drmb-schedule-parser-'));
const output = path.join(temp, 'names.json');
const code = match[1].replaceAll('/tmp/drmb_existing_names.json', output);
try {
  for (const raw of ['', '{', '<html>unavailable</html>', '{}', '{"data":{}}', '{"items":[{}]}', '{"items":[{"name":""}]}']) {
    const result = spawnSync(process.execPath, ['-e', code], { input: raw, encoding: 'utf8' });
    assert.notEqual(result.status, 0, `unknown inventory must abort: ${raw}`);
    assert.match(result.stderr, /FAIL:.*refusing to apply blind/);
    assert.equal(fs.existsSync(output), false, 'invalid inventory must not produce an empty names file');
  }
  for (const [raw, names] of [
    ['{"schedules":[]}', []],
    ['{"data":[{"id":"sched_fixture","name":"DRMB Monitor"}]}', ['DRMB Monitor']],
    ['{"items":[{"schedule_id":"sched_fixture","name":"DRMB Reporter"}]}', ['DRMB Reporter']],
  ]) {
    const result = spawnSync(process.execPath, ['-e', code], { input: raw, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(output, 'utf8')), names);
  }
  const duplicateMatch = script.match(/if node -e '([\s\S]*?)' "\$NAME"/);
  assert.ok(duplicateMatch, 'duplicate-name guard must be present');
  const duplicateCode = duplicateMatch[1].replaceAll('/tmp/drmb_existing_names.json', output);
  for (const raw of ['', '{', '{}', '[""]', '[2]', 'null']) {
    fs.writeFileSync(output, raw);
    const result = spawnSync(process.execPath, ['-e', duplicateCode, 'DRMB Monitor'], { encoding: 'utf8' });
    assert.equal(result.status, 2, 'unreadable duplicate-name inventory must abort');
    assert.match(result.stderr, /FAIL:.*refusing to apply blind/);
  }
  for (const [names, status] of [[[], 0], [['DRMB Monitor'], 1], [['DRMB Reporter'], 0]]) {
    fs.writeFileSync(output, JSON.stringify(names));
    const result = spawnSync(process.execPath, ['-e', duplicateCode, 'DRMB Monitor'], { encoding: 'utf8' });
    assert.equal(result.status, status, result.stderr);
  }
  console.log('  ok   malformed/unknown inventories abort; valid empty/populated inventories retain duplicate names');
} finally { fs.rmSync(temp, { recursive: true, force: true }); }
NODE
then :; else FAIL=1; fi

echo "== every shell script in the repo parses =="
# An apostrophe inside a `node -e ...` block written with single quotes closes the string, and the damage
# surfaces as a syntax error at some later parenthesis — which is loud only if something actually runs the
# file. This happened on 17 Nov 2026 while editing scripts/refresh_universe.sh, in a comment, three edits
# before any gate looked at it. bash -n costs milliseconds and catches the class.
if node -e '
const { spawnSync } = require("node:child_process");
const fs = require("node:fs"), path = require("node:path");
const files = [];
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === ".git" || e.name === ".qoder") continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p); else if (e.name.endsWith(".sh")) files.push(p);
  }
})(".");
const bad = [];
for (const f of files) {
  const r = spawnSync("bash", ["-n", f], { encoding: "utf8" });
  // The status is not the signal. /bin/bash on macOS is 3.2, and `bash -n` on it prints
  // "unexpected EOF while looking for matching )" to stderr and then EXITS 0 — measured here on a
  // deliberately broken copy of apply_schedules.sh. Checking only r.status would have made this gate a
  // table of contents. Anything written on stderr by a parser is a finding; a clean parse says nothing.
  const err = String(r.stderr ?? "").trim();
  if (r.status !== 0 || err) bad.push(`${f}: ${err.split("\n")[0] || "exit " + r.status}`);
}
if (bad.length) { console.log(bad.map((b) => "  FAIL " + b).join("\n")); process.exit(1); }
console.log(`  ok   ${files.length} shell scripts parse (status AND stderr both checked)`);
'; then :; else FAIL=1; fi

echo
if [ "$FAIL" = 0 ]; then
  echo "validate_config: PASS"
else
  echo "validate_config: FAIL — fix before any schedule is applied"
fi
exit $FAIL
