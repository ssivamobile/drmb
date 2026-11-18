#!/usr/bin/env bash
# apply_schedules.sh — create the Qoder Forward-Mode schedules defined in config/schedule.json.
#
# Design notes that matter at 3am on the first trading day:
#   * It is idempotent by REFUSAL, not by update: it lists existing schedules first, and refuses to POST a
#     schedule whose NAME is already live. This repo has no verified update endpoint, and inventing one is
#     how a script starts mutating the wrong objects. Twelve "DRMB Monitor - Position Cycle" entries means
#     twelve concurrent pollers writing the same orders. max_concurrent_runs is per-schedule, not global.
#   * The PAT is read from the environment and never echoed. Any curl failure output is scrubbed, since
#     an Authorization header can leak through a verbose error.
#   * Placeholders (idn_REPLACE_ME / env_REPLACE_ME / tmpl_* ids) must be resolved BEFORE POSTing, or the
#     API will happily create a schedule that can never run. Unresolved placeholders are a hard error.
#   * A POST that did not come back with a schedule id is a failure, not a maybe: curl exits 0 on an HTTP
#     500, and a script that prints "applied" there is the classic "printed success while nothing
#     happened" failure mode this repo's verification exists to catch.
#   * Nothing here is applied without --yes; the default is a printed plan.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1

API=${QODER_API_BASE:-https://api.qoder.com/api/v1/forward}
DRY=1; ONLY=""
for a in "$@"; do
  case "$a" in
    --yes) DRY=0 ;;
    --list) ONLY=list ;;
    --dry-run) DRY=1 ;;
    --schedule=*) ONLY="${a#--schedule=}" ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "unknown argument: $a" >&2; exit 2 ;;
  esac
done

[ -f .env ] && { set -a; . ./.env; set +a; }
if [ -z "${QODER_PAT:-}" ]; then
  echo "QODER_PAT is not set. Put it in .env (gitignored) or export it. It is never written to a file here." >&2
  exit 2
fi
command -v curl >/dev/null || { echo "curl is required"; exit 2; }

# Redaction has to work before anything else in this file does, so it is ERE with balanced groups and no
# GNU-only syntax. The previous BRE form, s/\("access_token"[^,]*/... , never closed its group: sed exits 1
# on both BSD and GNU, which meant (a) the PAT was never actually scrubbed and (b) under `set -euo
# pipefail` the whole script died at the listing step on macOS — the credential filter failing closed into
# an aborted run is the survivable outcome, but it is still a filter that has never filtered anything.
scrub() {
  sed -E -e 's/"access_token"[[:space:]]*:[[:space:]]*"[^"]*"/"access_token":"[REDACTED]"/g' \
         -e 's/Bearer[[:space:]]+[A-Za-z0-9._~+\/=-]+/Bearer [REDACTED]/g'
}

echo "== preflight: config must be valid and placeholders resolved =="
bash scripts/validate_config.sh >/tmp/drmb_validate.log 2>&1 || { tail -20 /tmp/drmb_validate.log; echo "refusing to apply an invalid config"; exit 1; }
grep -q 'validate_config: PASS' /tmp/drmb_validate.log || { tail -20 /tmp/drmb_validate.log; exit 1; }
echo "  ok config validates"

UNRESOLVED=$(node -e '
  const fs = require("node:fs");
  const s = JSON.parse(fs.readFileSync("config/schedule.json","utf8"));
  const bad = [];
  const scan = (o, where) => {
    if (Array.isArray(o)) return o.forEach((v,i) => scan(v, `${where}[${i}]`));
    if (o && typeof o === "object") for (const [k,v] of Object.entries(o)) scan(v, `${where}.${k}`);
    if (typeof o === "string" && /REPLACE_ME|REPLACE_WITH_EXACT_VERSION/.test(o)) bad.push(`${where} = ${o}`);
  };
  scan({ templates: s.templates, defaults: s.defaults, schedules: s.schedules }, "config");
  // templates and defaults are in that scan now because they were not, and the one field the console
  // hands back per template — templates.*.template_id — was therefore never checked. A schedule whose
  // template_id is still the local key (tmpl_research) POSTs fine and can never run, which is worse
  // than a POST that fails: it looks deployed.
  for (const sc of s.schedules ?? []) {
    if (!s.templates?.[sc.template_id]) bad.push(`schedules[${sc.key}].template_id = ${sc.template_id} (no such key in templates)`);
  }
  // Report which identity/environment/template the operator still has to fill in, then exit nonzero.
  if (bad.length) { console.log(bad.slice(0,6).join("\n")); process.exit(1); }
') || { echo "  FAIL unresolved placeholders:"; printf '%s\n' "$UNRESOLVED" | sed 's/^/        /'; echo "  Fill them from the Day-1 probe output and the Qoder console, per docs/runbook.md step 1."; exit 1; }
echo "  ok placeholders resolved"

# Skill pins must be exact versions: an unpinned `latest` means a judge replaying the run tomorrow gets a
# different binary than the one that produced the numbers in the report.
PINNED=$(node -e '
  const s = JSON.parse(require("node:fs").readFileSync("config/schedule.json","utf8"));
  const p = s.skill_pins || {};
  const bad = Object.entries(p).filter(([,v]) => /REPLACE|latest|^\s*$/.test(String(v)));
  if (bad.length) { console.log(bad.map(([k])=>k).join(", ")); process.exit(1); }
' ) || { echo "  FAIL these skills are not pinned to an exact version: $PINNED"; echo "  Run scripts/pin_skills.sh after installing them."; exit 1; }
echo "  ok all skills pinned to exact versions"

echo "== existing schedules =="
# A listing that fails must abort, not read as "empty": treating a transport failure as no-existing-
# schedules is how the script POSTs a second monitor on top of a first one it could not see.
EXISTING=$(curl -sS -H "Authorization: Bearer $QODER_PAT" "$API/schedules" | scrub) || { echo "  FAIL could not list existing schedules — refusing to apply blind (duplicate monitors are worse than no monitor)"; exit 1; }
printf '%s' "$EXISTING" | node -e '
  let raw=""; process.stdin.on("data",d=>raw+=d).on("end",()=>{
    const fs = require("node:fs");
    let j; try { j = JSON.parse(raw); } catch {
      console.error("        FAIL: unreadable schedule listing — refusing to apply blind");
      process.exit(1);
    }
    const list = j?.schedules ?? j?.data ?? j?.items;
    if (!Array.isArray(list) || list.some(s => !s || typeof s.name !== "string" || !s.name.trim())) {
      console.error("        FAIL: the listing did not contain a recognized schedule list — refusing to apply blind");
      process.exit(1);
    }
    console.log(`        ${list.length} schedule(s) already on this environment`);
    for (const s of list) console.log(`        ${s.id ?? s.schedule_id}  ${s.name}`);
    fs.writeFileSync("/tmp/drmb_existing_names.json", JSON.stringify(list.map(s=>s.name).filter(Boolean)));
  });' || { echo "  FAIL could not read the existing-schedule listing — refusing to apply blind"; exit 1; }

if [ "$ONLY" = list ]; then exit 0; fi

echo "== plan =="
node -e '
  const fs = require("node:fs");
  const s = JSON.parse(fs.readFileSync("config/schedule.json","utf8"));
  const only = process.argv[1];
  // The schedules carry the LOCAL template key; the API needs the console id. Resolve it here, and stop
  // the plan rather than print a schedule that would be created dead.
  const resolveTemplate = (sc) => {
    const t = s.templates?.[sc.template_id] ?? {};
    const tid = String(t.template_id ?? sc.body.template_id ?? "");
    if (!tid || /REPLACE/.test(tid) || tid === sc.template_id) {
      console.log(`      FATAL: templates.${sc.template_id}.template_id is not a console id (got "${tid || "<absent>"}")`);
      console.log("             Create the template, put its id in config/schedule.json, and re-run. docs/runbook.md step 4.");
      process.exit(1);
    }
    return tid;
  };
  for (const sc of s.schedules) {
    if (only && only !== "list" && sc.key !== only) continue;
    const t = sc.body.trigger_policy || {};
    console.log(`  ${sc.key}`);
    console.log(`      name  ${sc.body.name}`);
    console.log(`      template ${sc.template_id} -> ${resolveTemplate(sc)}`);
    console.log(`      trigger ${t.type} ${t.expression}${t.timezone ? " (" + t.timezone + ")" : ""}`);
    if (t.type === "cron" && !t.timezone) { console.log("      FATAL: cron without timezone - the API rejects this"); process.exit(1); }
    if (t.start_at || t.stop_at) console.log(`      window ${t.start_at ?? "-"} .. ${t.stop_at ?? "-"}`);
    console.log(`      concurrent ${sc.body.execution?.max_concurrent_runs ?? 1}  session ${sc.body.execution?.session_mode ?? "new_session"}`);
  }
' "${ONLY:-}"

if [ "$DRY" = 1 ]; then
  echo
  echo "Nothing was POSTed. Re-run with --yes to apply. (Deliberate: creating twelve live schedules is"
  echo "not a reversible action, and a duplicate monitor is worse than no monitor.)"
  exit 0
fi

echo "== apply =="
node -e '
  const fs = require("node:fs");
  const s = JSON.parse(fs.readFileSync("config/schedule.json","utf8"));
  const only = process.argv[1];
  const out = [];
  for (const sc of s.schedules) {
    if (only && sc.key !== only) continue;
    const body = JSON.parse(JSON.stringify(sc.body));
    // Send the console id, never the local key. The plan stage has already refused if it is unresolved,
    // so a body leaving here with a tmpl_* id would be a bug in this file rather than an operator error.
    body.template_id = s.templates?.[sc.template_id]?.template_id ?? body.template_id;
    if (String(body.template_id) === sc.template_id) {
      console.error(`apply: ${sc.key} still carries the local template key ${sc.template_id} — refusing to POST it`);
      process.exit(1);
    }
    delete body._note;
    out.push({ key: sc.key, body });
  }
  fs.writeFileSync("/tmp/drmb_apply.json", JSON.stringify(out, null, 2));
' "${ONLY:-}"

# Resources are declared per-schedule because chat attachments are NOT copied into a Schedule: a run
# that cannot see config/params.yaml will improvise thresholds, and improvising thresholds is how a
# compliant system starts losing money quietly.
node -e '
  const fs = require("node:fs");
  const items = JSON.parse(fs.readFileSync("/tmp/drmb_apply.json","utf8"));
  const def = JSON.parse(fs.readFileSync("config/schedule.json","utf8")).defaults;
  for (const it of items) {
    if (!it.body.resources) it.body.resources = def.resources;
    if (!it.body.identity_id || /REPLACE/.test(it.body.identity_id)) it.body.identity_id = def.identity_id;
    if (!it.body.environment_id || /REPLACE/.test(it.body.environment_id)) it.body.environment_id = def.environment_id;
  }
  fs.writeFileSync("/tmp/drmb_apply.json", JSON.stringify(items, null, 2));
'

n=$(node -e 'console.log(JSON.parse(require("node:fs").readFileSync("/tmp/drmb_apply.json","utf8")).length)')
echo "  $n schedule(s) to apply"
i=0
while [ "$i" -lt "$n" ]; do
  KEY=$(node -e "console.log(JSON.parse(require('node:fs').readFileSync('/tmp/drmb_apply.json','utf8'))[$i].key)")
  NAME=$(node -e "console.log(JSON.parse(require('node:fs').readFileSync('/tmp/drmb_apply.json','utf8'))[$i].body.name)")
  # Refuse to POST a name that is already live. A re-run that duplicates the monitor (or the 12:45 flatten
  # on top of a stale 15:45 one) is exactly the failure the header names; refusing is the idempotency.
  if node -e '
    const fs = require("node:fs");
    let names;
    try { names = JSON.parse(fs.readFileSync("/tmp/drmb_existing_names.json","utf8")); } catch {}
    if (!Array.isArray(names) || names.some(n => typeof n !== "string" || !n.trim())) {
      console.error("        FAIL: unreadable duplicate-name inventory — refusing to apply blind");
      process.exit(2);
    }
    process.exit(names.includes(process.argv[1]) ? 1 : 0);
  ' "$NAME"; then :; else
    rc=$?
    if [ "$rc" != 1 ]; then
      echo "  FAIL $KEY: duplicate-name inventory could not be verified — refusing to apply blind."
      exit 1
    fi
    echo "  FAIL $KEY: a schedule named \"$NAME\" already exists on this environment."
    echo "        Re-POSTing it would duplicate it. Remove the old one in the Qoder console (or keep it, if"
    echo "        that is the one you want) and re-run. There is no silent update path."
    exit 1
  fi
  RESP=$(curl -sS -X POST -H "Authorization: Bearer $QODER_PAT" -H 'Content-Type: application/json' \
       -d "$(node -e "console.log(JSON.stringify(JSON.parse(require('node:fs').readFileSync('/tmp/drmb_apply.json','utf8'))[$i].body))")" \
       "$API/schedules" | scrub) || { echo "  FAIL $KEY: the POST did not complete — nothing was applied for this schedule"; exit 1; }
  printf '%s' "$RESP" | node -e '
    let raw=""; process.stdin.on("data",d=>raw+=d).on("end",()=>{
      let j={}; try { j=JSON.parse(raw); } catch {}
      const id = j.id ?? j.schedule_id ?? "";
      const err = j.error ?? j.message ?? "";
      console.log(process.argv[1] + " -> " + (id || "(no id)") + (err ? "  ERROR: " + err : ""));
      // curl exits 0 on an HTTP 500, so the verdict lives in the body. No id means not applied.
      if (!id) process.exit(1);
    });' "$KEY" || { echo "  FAIL $KEY: the API response carried no schedule id — do not treat this schedule as applied"; exit 1; }
  i=$((i+1))
done

echo
echo "Next: smoke-test each one. A schedule that has never completed a run is not a control, it is a hope:"
echo "  POST $API/schedules/{id}/run   then   GET $API/schedule_runs/{run_id}"
echo "Do that for monitor_cycle BEFORE leaving the system unattended overnight."
