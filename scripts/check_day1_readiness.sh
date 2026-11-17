#!/usr/bin/env bash
# check_day1_readiness.sh — print, in order, what still stands between this working copy and a trade.
#
# Why this file exists: on 17 Nov every offline gate was green and the answer to "can we trade today?"
# still required a human to run eight ad-hoc shell checks by hand. Green gates prove the CONFIG is honest;
# they say nothing about the machine, the broker session, or the placeholders that only the console can
# fill. This script checks the second category, read-only, and names the single next action.
#
# It never opens a connection, never runs a broker command, and never prints a secret value — only whether
# a variable is set. Exit 0 means every check below passed; it does not mean "safe to trade", which remains
# a human judgement (docs/runbook.md step 3).
#
# Deliberately NOT `set -e`: this script's job is to report every gap in one pass. A readiness check that
# dies at the first missing thing makes the operator run it four times to learn one list.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 2

GAPS=(); NOTES=()
gap() { GAPS+=("$1"); }
note() { NOTES+=("$1"); }

command -v node >/dev/null || { echo "node is required (the gate needs it anyway)"; exit 2; }

# ---------------------------------------------------------------- the day we are asking about
# ET, not local: the challenge's session dates are exchange dates, and a machine set to another zone must
# not read "today" as a session day. Same lookup the gate uses (Intl, DST-aware).
TODAY=$(node -e '
  const p = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
  const g = p.reduce((a, x) => (a[x.type] = x.value, a), {});
  console.log(`${g.year}-${g.month}-${g.day}`);
') || { echo "could not resolve the ET date (no ICU timezone data?)"; exit 2; }

# thresholds are read from config, never restated here (AGENTS.md "Where numbers live")
ruby -rjson -ryaml -e 'File.write("/tmp/drmb_ready_params.json",   JSON.generate(YAML.load_file("config/params.yaml")))'   2>/dev/null || { echo "could not read config/params.yaml"; exit 2; }
ruby -rjson -ryaml -e 'File.write("/tmp/drmb_ready_universe.json", JSON.generate(YAML.load_file("config/universe.yaml")))' 2>/dev/null || { echo "could not read config/universe.yaml"; exit 2; }

read -r WIN_START WIN_END <<EOF2
$(node -e '
  const p = JSON.parse(require("fs").readFileSync("/tmp/drmb_ready_params.json","utf8"));
  const w = p.meta.challenge_window;
  console.log(String(w.start).slice(0,10), String(w.end).slice(0,10));
')
EOF2

if [[ "$TODAY" < "$WIN_START" || "$TODAY" > "$WIN_END" ]]; then
  note "today ($TODAY ET) is outside the challenge window $WIN_START..$WIN_END — readiness is informational"
else
  note "today is $TODAY ET, inside the window $WIN_START..$WIN_END"
fi

# ---------------------------------------------------------------- 1. the broker CLI and its gateway
if command -v moomoo >/dev/null 2>&1; then
  echo "  ok   the moomoo CLI is on PATH"
else
  gap "1. Install the moomoo CLI and sign in — docs/runbook.md step 1b. Nothing that reads the account can run without it."
fi

if pgrep -fq "moomoo_OpenD" 2>/dev/null; then
  echo "  ok   the OpenD gateway app is running"
else
  # Not a blocker for the CLI: the Day-1 probe's own Q0b hint says the CLI signs in over OAuth and needs
  # no OpenD. It is a blocker for the MCP connector path, which docs/mcp_surface.md conditions on OpenD
  # being up. Stated that way so this line does not assert more than the evidence does.
  note "OpenD is not running — not required by the moomoo CLI (probe Q0b), but docs/mcp_surface.md conditions the connector path on it"
fi

# ---------------------------------------------------------------- 2. the Day-1 probe
# probe/out/selftest is the stub's output and proves nothing about the broker, so it does not count here.
PROBE_JSON=$(ls -1t probe/out/*/findings.json 2>/dev/null | grep -v "/selftest/" | head -1)
if [[ -n "${PROBE_JSON:-}" ]]; then
  echo "  ok   probe findings present: $PROBE_JSON ($(date -r "$(dirname "$PROBE_JSON")" '+%Y-%m-%d' 2>/dev/null || echo '?'))"
else
  gap "3. Run the Day-1 probe — read-only pass first, then the authorised pass (docs/runbook.md step 1b). It answers the account, chain and expiries questions this repo cannot guess."
fi

# ---------------------------------------------------------------- 3. what the book believes about itself
BUD=$(node -e '
  const fs = require("fs");
  const b = JSON.parse(fs.readFileSync("state/budget.json","utf8"));
  const out = [];
  if (/REPLACE/.test(String(b.account_id))) out.push("account_id");
  if (b.kill_switch !== false) out.push("kill_switch");
  if (!(Number(b.equity) > 0)) out.push("equity");
  if (String(b.date) !== process.argv[1]) out.push("stale-date");
  console.log(out.join(" "));
' "$TODAY")
for f in ${BUD:-}; do
  case "$f" in
    account_id)   gap "4. Write the account id the probe resolved into state/budget.json — never by hand from memory (Q2c prints it)." ;;
    kill_switch)  gap "5. A human has to decide to release the kill switch in state/budget.json. This script will not do it, and a passing check here must never become automatic." ;;
    equity)       gap "6. state/budget.json still carries the seed equity. The first orchestrator run overwrites it from the broker; until then entries are refused by design." ;;
    stale-date)   gap "7. state/budget.json is stamped for a previous day — the daily loop refreshes it, or flatten the seed and restart the loop." ;;
  esac
done
[[ -z "${BUD:-}" ]] && echo "  ok   state/budget.json is a live book: account id, kill switch released, equity read, dated today"

if [[ -f state/PAUSE ]]; then
  gap "8. state/PAUSE exists: opens are blocked (flatten-only). Remove it when the incident is closed — docs/runbook.md."
fi

# ---------------------------------------------------------------- 4. the universe the screener walks
FLOOR=$(node -e '
  const u = JSON.parse(require("fs").readFileSync("/tmp/drmb_ready_universe.json","utf8"));
  console.log(u.fallback_if_membership_files_missing.if_plate_walk_yields_fewer_than);
')
if [[ -f state/universe.json && -f config/members/sector_map.json ]]; then
  # The builder writes { fetched_at, count, names, floors_not_applied } — read the shape it actually
  # produces, not the one this script guessed first. A checker that silently reads a missing field as zero
  # reports "0 names, below floor" forever and looks like it is protecting you.
  UN=$(node -e '
    const fs = require("fs");
    const u = JSON.parse(fs.readFileSync("state/universe.json","utf8"));
    const names = Array.isArray(u.names) ? u.names.length : 0;
    const count = Number.isFinite(u.count) ? u.count : names;
    // The walk stamp answers "how much of the sector taxonomy is this file?" — a universe built from 12 of
    // 145 plates can hold plenty of names and still leave whole sectors outside the heat cap, and the count
    // alone cannot tell those two apart. An absent stamp is reported as absent, never read as full.
    const w = u.walk ?? null;
    const walk = !w ? "unstamped" : (w.partial === true ? "PARTIAL" : "full") + ":" + (w.plates_walked ?? "?") + "/" + (w.plates_available ?? "?");
    console.log([count, String(u.fetched_at ?? u.refreshed_at ?? "?").slice(0,10),
                 (u.floors_not_applied ?? []).join(","), walk].join(" | "));
  ')
  COUNT=$(printf '%s' "$UN" | cut -d'|' -f1 | tr -d ' ')
  WHEN=$(printf '%s' "$UN" | cut -d'|' -f2 | tr -d ' ')
  MISSED_FLOORS=$(printf '%s' "$UN" | cut -d'|' -f3 | tr -d ' ')
  WALK=$(printf '%s' "$UN" | cut -d'|' -f4 | tr -d ' ')
  if [[ -n "$MISSED_FLOORS" ]]; then
    note "universe floors not applied for: $MISSED_FLOORS — the broker fields were absent, so G13/G14 are enforced at audit time only"
  fi
  if (( COUNT > FLOOR )); then
    echo "  ok   universe has $COUNT names (floor $FLOOR), refreshed $WHEN, walk $WALK"
    [[ "$WHEN" < "$WIN_START" ]] && gap "9. The universe was refreshed before the window opened — re-run scripts/refresh_universe.sh --refresh so the sector keys are current."
  else
    gap "9. The universe has $COUNT names, at or under the floor of $FLOOR: fail closed and re-run scripts/refresh_universe.sh --refresh (config/universe.yaml halts entries below the floor)."
  fi
  case "$WALK" in
    full:*) : ;;
    PARTIAL:*) gap "9b. state/universe.json was built from a PARTIAL plate walk ($WALK): sectors that are not in the file are not in the 6% heat cap either. Re-run without --plates." ;;
    *) gap "9b. state/universe.json carries no walk stamp, so nothing here says how many industry plates it covers (the field was added 17 Nov). Re-run scripts/refresh_universe.sh --refresh." ;;
  esac
else
  gap "9. Run scripts/refresh_universe.sh --refresh — the sector key drives the heat cap, so a missing map means the book cannot be measured, and a remembered list means a fabricated universe."
fi

# ---------------------------------------------------------------- 5. schedules: config side
SCH=$(node -e '
  const fs = require("fs");
  const s = fs.readFileSync("config/schedule.json","utf8");
  const j = JSON.parse(s);
  const out = [];
  if (/REPLACE/.test(s)) out.push("placeholders");
  const pins = Object.entries(j.skill_pins || {}).filter(([,v]) => /REPLACE|latest|^\s*$/.test(String(v)));
  if (pins.length) out.push("unpinned:" + pins.length);
  console.log(out.join(" "));
')
[[ "$SCH" == *placeholders* ]] && gap "10. config/schedule.json still has REPLACE placeholders — the identity, environment and template ids come from the Qoder console (docs/runbook.md step 4)."
[[ "$SCH" == *unpinned* ]]     && gap "11. Skills are not pinned to exact versions — bash scripts/pin_skills.sh after installing them (a judge replaying an unpinned run gets a different binary)."
[[ "$SCH" == "" ]] && echo "  ok   schedule config is placeholder-free and every skill is pinned to an exact version"

# ---------------------------------------------------------------- 6. credentials, by presence only
# Only ever "set or not set". A readiness script that echoes a token is a leak in the tool whose whole job
# is to look for leaks; .env is gitignored and is never read into anything here.
if [[ -n "${QODER_PAT:-}" ]]; then
  echo "  ok   QODER_PAT is set in the environment (value not printed)"
elif [[ -f .env ]] && grep -q '^QODER_PAT=' .env; then
  echo "  ok   QODER_PAT is present in .env (value not printed)"
else
  gap "12. No QODER_PAT available to scripts/apply_schedules.sh — put it in .env (gitignored) or run through scripts/with_secret.sh."
fi

# ---------------------------------------------------------------- report
echo
for n in ${NOTES[@]+"${NOTES[@]}"}; do echo "  · $n"; done
echo
if (( ${#GAPS[@]} == 0 )); then
  echo "READY — no offline gap found. The remaining judgement (release the kill switch, watch the first"
  echo "cycle) is a human's, per docs/runbook.md step 3."
  exit 0
fi
echo "NOT READY — ${#GAPS[@]} gap(s). In runbook order:"
for g in "${GAPS[@]}"; do echo "  $g"; done
echo
echo "NEXT: $(printf '%s' "${GAPS[0]}" | sed -E 's/^[0-9]+\. //')"
exit 1
