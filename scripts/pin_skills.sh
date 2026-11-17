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
  const fs = require("node:fs");
  const s = JSON.parse(fs.readFileSync("config/schedule.json","utf8"));
  const need = new Set();
  // Two shapes have existed for templates.*.skills: the flat array this config uses, and an older
  // { by_kind: { moomoo: [...] } } grouping. Read both. An extractor that quietly returns nothing for a
  // shape it does not recognise is exactly how this script once pinned an EMPTY set and reported success:
  // "".split(/\s+/) yields [""], and every installed name satisfies "".includes(""), so the first
  // alphabetically-installed skill was written to skill_pins[""] and the eight real ones were left as
  // REPLACE_WITH_EXACT_VERSION. A silence here costs runbook step 4 the whole day.
  for (const t of Object.values(s.templates)) {
    for (const k of Array.isArray(t.skills) ? t.skills : (t.skills?.by_kind?.moomoo ?? [])) {
      if (typeof k === "string" && k.trim()) need.add(k.trim());
    }
  }
  if (!need.size) {
    console.error("  FAIL no template references any skill in config/schedule.json.");
    console.error("  Refusing to continue: pinning an empty set is what made this script lie before.");
    process.exit(1);
  }
  // A capability that is uninstalled by design must not even be resolved by name — a lookup that
  // succeeds would put a live-trading version into skill_pins and a green line in this log.
  const banned = Object.keys(s.not_installed_by_design ?? {});
  const bound = [...need].filter((n) => banned.includes(n));
  if (bound.length) {
    console.error("  FAIL a not_installed_by_design skill is bound to a template: " + bound.join(", "));
    process.exit(1);
  }
  fs.writeFileSync("/tmp/drmb_skills.need", [...need].sort().join(" ") + "\n");
'
tr ' ' '\n' < /tmp/drmb_skills.need | sed '/^$/d; s/^/  /'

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
const need = fs.readFileSync("/tmp/drmb_skills.need", "utf8").split(/\s+/).filter(Boolean);
if (!need.length) {
  console.error("  FAIL the reference list is empty — refusing to write skill_pins rather than report a");
  console.error("  successful pin of nothing at all.");
  process.exit(1);
}
const missing = [];
cfg.skill_pins = cfg.skill_pins || {};
delete cfg.skill_pins[""];        // the artifact of the old empty-set bug, if a previous run left one
for (const n of need) {
  const entries = Object.entries(have);
  // Exact name, then scoped name (org/skill), then substring — in that order. Substring last, and never
  // for an empty needle, because "moomoo-quote" would otherwise happily match whatever sorts first.
  const hit = entries.find(([k]) => k === n)
           || entries.find(([k]) => k.endsWith("/" + n))
           || entries.find(([k]) => n.length > 3 && k.includes(n));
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

# Attach the resolved versions to each template. The skills ARRAYS ARE KEPT AS ARRAYS ON PURPOSE.
# scripts/validate_config.sh and scripts/verify_compliance.sh both walk `k === "skills" && Array.isArray(v)`
# to prove no prohibited skill is bound anywhere; an earlier version of this block replaced the array with
# a nested object, which made that walk match nothing — a pinned config would then have had a forbidden-skill
# scan that silently reports ok because it has stopped looking. Names stay, versions are added beside them.
node - <<'NODE'
const fs = require("node:fs");
const p = "config/schedule.json";
const s = JSON.parse(fs.readFileSync(p, "utf8"));
for (const [k, t] of Object.entries(s.templates)) {
  const names = Array.isArray(t.skills) ? t.skills : (t.skills?.by_kind?.moomoo ?? []);
  if (!names.length) continue;
  t.skills = names;
  const unresolved = names.filter((n) => !s.skill_pins[n] || /REPLACE/.test(String(s.skill_pins[n])));
  t.skill_versions = Object.fromEntries(names.map((n) => [n, s.skill_pins[n] ?? "UNRESOLVED"]));
  t._skill_source = "names bound here; versions resolved by scripts/pin_skills.sh from the installed set";
  console.log(`  ${k}: ${names.length} skill name(s) kept as an array, ${names.length - unresolved.length} version(s) resolved`
    + (unresolved.length ? `, UNRESOLVED: ${unresolved.join(", ")}` : ""));
}
fs.writeFileSync(p, JSON.stringify(s, null, 2) + "\n");
NODE

echo
echo "Done. Confirm with: bash scripts/verify_compliance.sh"
echo "(validate_config.sh walks every skills array to prove no prohibited skill is bound, and refuses a"
echo " non-submitter holding an order-capable skill without its open_risk block — both run on the output.)"
