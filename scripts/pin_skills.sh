#!/usr/bin/env bash
# pin_skills.sh — resolve every skill in config/schedule.json to an exact installed version and write
# the pins back.
#
# Why this exists: a Schedule that references a skill by name alone gets whatever is current when the
# cron fires. Tomorrow's "latest" is not today's "latest", and a judge replaying decisions.jsonl cannot
# reproduce a trade if the tool that sized it changed underneath. Pinned version = reproducible run.
#
# It never invents a version. If a skill is not installed, this says so and stops, because writing a
# guessed "1.0.0" into the config is worse than an unresolved placeholder: a placeholder fails loudly at
# apply time, a plausible-looking wrong version fails silently at 21:35 when the report does not build.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1

MANAGER=${SKILL_MANAGER:-auto}
DRY=0
for a in "$@"; do case "$a" in --dry-run) DRY=1 ;; -h|--help) sed -n '2,14p' "$0"; exit 0 ;; *) echo "unknown arg $a" >&2; exit 2 ;; esac; done

[ -f .env ] && { set -a; . ./.env; set +a; }

echo "== skills referenced by the config =="
node -e '
  const s = JSON.parse(require("node:fs").readFileSync("config/schedule.json","utf8"));
  const need = new Set();
  for (const t of Object.values(s.templates)) for (const k of t.skills?.by_kind?.moomoo ?? []) need.add(k);
  console.log([...need].join(" "));
' > /tmp/drmb_skills.need
cat /tmp/drmb_skills.need | tr ' ' '\n' | sed 's/^/  /'

# The CLI surface for listing installed skills is not stable across releases, so probe the plausible
# shapes and use whichever answers. A script that hard-codes one invocation breaks on an upgrade and
# the breakage looks like "no skills installed".
echo "== detect the skill manager =="
RAW=""
try_list() {
  local cmd="$1"
  echo "  trying: $cmd"
  if out=$(eval "$cmd" 2>/dev/null) && [ -n "$out" ]; then RAW="$out"; echo "    -> answered"; return 0; fi
  echo "    -> no answer"; return 1
}
LIST_OK=0
case "$MANAGER" in
  auto)
    for cmd in "npx --yes skills ls --json" "npx --yes skills list --json" "qoder skills ls --json"; do   # moomoo is not a skill manager and has no skills command
      if try_list "$cmd"; then LIST_OK=1; break; fi
    done
    ;;
  *) try_list "$MANAGER" && LIST_OK=1 ;;
esac

if [ "$LIST_OK" = 0 ]; then
  cat <<'MSG'
  FAIL: no skill manager answered.

  This is the expected state on a fresh machine. Options, in order of preference:
    1. Install the skills through the Qoder extension marketplace, then re-run this script;
    2. point SKILL_MANAGER at the command that lists them, e.g.
         SKILL_MANAGER="qoder skills ls --json" bash scripts/pin_skills.sh
    3. as a last resort, read the version strings off the installed package metadata by hand and write
       them into config/schedule.json -> skill_pins, then re-run scripts/verify_compliance.sh.

  What is blocked until then: apply_schedules.sh refuses to POST unpinned schedules, which is the
  intended outcome. An unpinned schedule is a non-reproducible one.
MSG
  exit 1
fi

echo "== detected versions =="
node - "$RAW" <<'NODE' > /tmp/drmb_skills.have
const raw = process.argv[2];
let j; try { j = JSON.parse(raw); } catch { console.error("  the manager did not return JSON; parse aborted"); process.exit(1); }
const list = Array.isArray(j) ? j : (j.skills ?? j.data ?? j.items ?? j.packages ?? []);
const map = {};
for (const e of list) {
  const name = e.name ?? e.id ?? e.slug ?? e.package;
  const ver  = e.version ?? e.resolved ?? e.installed_version;
  if (name && ver) map[name] = ver;
}
console.log(JSON.stringify(map, null, 2));
NODE
cat /tmp/drmb_skills.have | sed 's/^/  /'

if [ "$DRY" = 1 ]; then echo; echo "Dry run: nothing written. Re-run without --dry-run to update skill_pins."; exit 0; fi

echo "== write pins =="
node - <<'NODE'
const fs = require("node:fs");
const cfgPath = "config/schedule.json";
const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
const have = JSON.parse(fs.readFileSync("/tmp/drmb_skills.have", "utf8"));
const need = fs.readFileSync("/tmp/drmb_skills.need", "utf8").trim().split(/\s+/);
const missing = [];
cfg.skill_pins = cfg.skill_pins || {};
for (const n of need) {
  const hit = Object.entries(have).find(([k]) => k === n || k.endsWith("/" + n) || k.includes(n));
  if (hit) cfg.skill_pins[n] = hit[1]; else missing.push(n);
}
if (missing.length) {
  console.error("  FAIL not installed: " + missing.join(", "));
  console.error("  Install them before applying schedules. skill_live_trading stays in");
  console.error("  not_installed_by_design and must never be installed or pinned.");
  process.exit(1);
}
fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n");
console.log("  pinned: " + need.join(", "));
NODE

# Rewrite the template skill arrays from by_kind.moomoo to the pinned map, so the object the agents
# actually instantiate carries the version rather than a name with an implicit "@latest".
node - <<'NODE'
const fs = require("node:fs");
const p = "config/schedule.json";
const s = JSON.parse(fs.readFileSync(p, "utf8"));
for (const [k, t] of Object.entries(s.templates)) {
  if (!t.skills?.by_kind) continue;
  t.skills = { pinned: s.skill_pins, note: t.skills.note ?? t.skills.by_kind.note,
    _source: "resolved by scripts/pin_skills.sh from the installed set; see config/schedule.json._readme[8]" };
  console.log(`  ${k}: skills -> pinned map (${Object.keys(s.skill_pins).length} entries)`);
}
fs.writeFileSync(p, JSON.stringify(s, null, 2) + "\n");
NODE

echo
echo "Done. Confirm with: bash scripts/verify_compliance.sh"
echo "(check #23 asserts every template resolves its skills through skill_pins, not loose names)"
