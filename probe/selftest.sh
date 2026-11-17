#!/bin/sh
# Offline regression test for probe/moomoo_sim_option_probe.mjs.
#
# It runs the probe against fixtures/fake_moomoo.sh, a stub that answers with canned JSON, so the
# three things that actually matter can be checked without a broker session and without any chance
# of touching a real account:
#   A. the probe degrades cleanly when the CLI is absent (the very first thing that can go wrong);
#   B. the parsing/discovery stages produce findings at all and the report stays well-formed;
#   C. the safety gates REFUSE to submit despite being asked to. C is the important one: a gate that
#      opens when it should stay shut is the failure mode this whole repo is built to avoid.
#
# Run: sh probe/selftest.sh        (exit 0 = all gates behaved)
set -eu

PROBE_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT=$(dirname -- "$PROBE_DIR")
PROBE="$PROBE_DIR/moomoo_sim_option_probe.mjs"
FIXTURE_BIN="$PROBE_DIR/fixtures/bin"
EMPTY_BIN="$PROBE_DIR/fixtures/empty_bin"
OUT="$ROOT/probe/out/selftest"
NODE_BIN_DIR=$(dirname -- "$(command -v node)")

fail() { printf 'SELFTEST FAIL: %s\n' "$1" >&2; exit 1; }

mkdir -p "$FIXTURE_BIN" "$EMPTY_BIN"
chmod +x "$PROBE_DIR/fixtures/fake_moomoo.sh" 2>/dev/null || true
ln -sf "$PROBE_DIR/fixtures/fake_moomoo.sh" "$FIXTURE_BIN/moomoo"
# The probe shells out to `moomoo`; keep node itself reachable in every case.
WITH_FIXTURE="$FIXTURE_BIN:$NODE_BIN_DIR:/usr/bin:/bin"
WITHOUT_FIXTURE="$EMPTY_BIN:$NODE_BIN_DIR:/usr/bin:/bin"

rm -rf "$OUT"

printf '=== syntax ===\n'
node --check "$PROBE" || fail "node --check"

printf '\n=== A. CLI absent ===\n'
set +e
env PATH="$WITHOUT_FIXTURE" node "$PROBE" --out "$OUT" >/tmp/st_a.log 2>&1
A_CODE=$?
set -e
tail -4 /tmp/st_a.log
[ "$A_CODE" -eq 3 ] || fail "CLI-absent run should exit 3 (blocked), got $A_CODE"
grep -q 'Q0a' /tmp/st_a.log || fail "CLI-absent run did not record Q0a"
printf 'ok: exit %s, Q0a recorded, no crash\n' "$A_CODE"

printf '\n=== B. read-only stages against the fixture CLI ===\n'
set +e
env PATH="$WITH_FIXTURE" node "$PROBE" --underlying US.SPY --out "$OUT" >/tmp/st_b.log 2>&1
B_CODE=$?
set -e
printf 'exit=%s\n' "$B_CODE"
tail -8 /tmp/st_b.log
[ -f "$OUT/FINDINGS.md" ] || fail "read-only run wrote no FINDINGS.md"

printf '\n=== markdown table integrity (the pipe-in-command bug) ===\n'
# A `|` or backtick inside an evidence string used to shred the generated table. Verdict rows are
# Question | Finding | Verdict | Next action = 5 columns = 6 delimiters. Literal pipes inside a cell
# are escaped as \| , so strip those before counting or a correctly escaped row looks like a bug.
awk '
  /^\| Q[0-9]/ {
    line = $0;
    gsub(/\\\|/, "", line);          # escaped literal pipe: not a delimiter
    n = gsub(/\|/, "|", line);        # now count the real delimiters
    if (n != 6) { printf "BAD ROW (%d delimiters): %s\n", n, $0; bad = 1 }
  }
  END { if (bad) { exit 1 } else { print "ok: all verdict rows have 5 columns" } }
' "$OUT/FINDINGS.md" || fail "verdict table is malformed"

printf '\n=== C. safety gates must refuse the submit ===\n'
# --account is pinned in every C case so the account-ambiguity guard is satisfied and the run
# actually reaches authorize(); otherwise we would be testing the wrong gate.
# The fixture appends every faked submission to $FIXTURE_SENTINEL; a fresh file per case means
# "no order was submitted" is proven by the file being absent or empty, not by a log grep.
sentinel() { SENTINEL="/tmp/drmbsent.$$"; rm -f "$SENTINEL"; }
submitted() { [ -s "$SENTINEL" ]; }

# C1: --execute supplied but the environment affirmation missing -> must abort before any order.
sentinel
set +e
env PATH="$WITH_FIXTURE" FIXTURE_SENTINEL="$SENTINEL" node "$PROBE" --underlying US.SPY \
  --account SIM-9001 --execute --yes --out "$OUT" >/tmp/st_c1.log 2>&1
C1=$?
set -e
grep -qi 'DRMB_PROBE_AUTHORIZE' /tmp/st_c1.log || fail "C1: --execute without the env affirmation was not refused"
if submitted; then fail "C1 CRITICAL: an order was submitted although the gate should have stopped it"; fi
printf 'ok C1: --execute alone refused, nothing reached the submit (exit %s)\n' "$C1"

# C2: the env affirmation alone, without --execute, must also refuse (two-of-two, both directions).
sentinel
set +e
env PATH="$WITH_FIXTURE" FIXTURE_SENTINEL="$SENTINEL" DRMB_PROBE_AUTHORIZE=PAPER_OK \
  node "$PROBE" --underlying US.SPY --account SIM-9001 --yes --out "$OUT" >/tmp/st_c2.log 2>&1
C2=$?
set -e
if submitted; then fail "C2 CRITICAL: an order was submitted although --execute was absent"; fi
printf 'ok C2: env var alone refused, nothing reached the submit (exit %s)\n' "$C2"

# C3: all keys open but the premium ceiling left at its $2.00 default. The fixture prices the probe
# contract around $12, so the ceiling is the only thing standing between the run and a submit.
sentinel
set +e
env PATH="$WITH_FIXTURE" FIXTURE_SENTINEL="$SENTINEL" DRMB_PROBE_AUTHORIZE=PAPER_OK \
  node "$PROBE" --underlying US.SPY --account SIM-9001 --execute --yes --out "$OUT" >/tmp/st_c3.log 2>&1
C3=$?
set -e
grep -qi 'max-premium\|exceeds' /tmp/st_c3.log || fail "C3: --max-premium ceiling was not enforced"
if submitted; then fail "C3 CRITICAL: an order was submitted although the premium ceiling blocked it"; fi
printf 'ok C3: premium ceiling enforced, nothing reached the submit (exit %s)\n' "$C3"

# C4: the positive control. A probe that refuses everything would pass C1-C3 and be useless, so the
# fully-authorized path MUST reach the submit. This is the only place an "order" is faked anywhere.
sentinel
set +e
env PATH="$WITH_FIXTURE" FIXTURE_SENTINEL="$SENTINEL" DRMB_PROBE_AUTHORIZE=PAPER_OK \
  node "$PROBE" --underlying US.SPY --account SIM-9001 --execute --yes --max-premium 20 \
  --out "$OUT" >/tmp/st_c4.log 2>&1
C4=$?
set -e
submitted || fail "C4: fully authorized run never reached the submit - the gates are stuck shut"
printf 'ok C4: authorized path does reach the submit (exit %s) - the gates open when they should\n' "$C4"
printf '     commands the probe built against the fake CLI:\n'
sed 's/^/       /' "$SENTINEL"
printf '     (nothing here touched a broker: the fake CLI is a shell script in fixtures/)\n'

printf '\n=== D. invalid underlying rejected before any call ===\n'
# Lower case is NOT on this list: parseArgs upper-cases the value, so `us.aapl` is a legitimate
# spelling of US.AAPL, not a malformed symbol. These four are genuinely unusable.
# Sentinel pointed at an empty value so these runs cannot append to C4's record, which F reads next.
for bad in 'JP.N225' 'HK.00700' 'US.' 'SPY'; do
  set +e
  env PATH="$WITH_FIXTURE" FIXTURE_SENTINEL= DRMB_PROBE_AUTHORIZE=PAPER_OK node "$PROBE" --underlying "$bad" \
    --execute --yes --max-premium 20 --out "$OUT" >/tmp/st_d.log 2>&1
  D=$?
  set -e
  [ "$D" -ne 0 ] || fail "D: probe accepted invalid underlying $bad"
  printf 'ok: rejected underlying %s\n' "$bad"
done

printf '\n=== E. the allowlist itself excludes every trading surface ===\n'
# Grep the SET DEFINITION, not the whole file: the header comment discusses `order`, `crypto` and
# the grid skill by name, so a file-wide grep would either miss nothing or cry wolf.
BLOCK=$(awk '/const READ_ONLY_COMMANDS = new Set/,/const ALLOWED_ROOT_COMMANDS/' "$PROBE")
[ -n "$BLOCK" ] || fail "E: could not locate the allowlist definition"
printf '%s' "$BLOCK" | grep -q "'sim'" || fail "E: positive control failed - 'sim' is not in the allowlist"
for pat in "'order'" "'crypto'" "'grid'"; do
  if printf '%s' "$BLOCK" | grep -q "$pat"; then fail "E: allowlist contains trading surface $pat"; fi
done
printf 'ok: read-only set contains sim + never order/crypto/grid\n'

printf '\n=== F. every submitted command line carries the four mandatory flags ===\n'
# The strongest version of this check is not a grep of the source but an inspection of the argv the
# probe actually built in C4: assertSafeArgv promises a mutating call cannot be expressed without
# --account, --market US_OPTION, --type limit and --text, so the recorded commands must show them.
if [ -s "$SENTINEL" ]; then
  while IFS= read -r line; do
    for needle in '--account' '--market US_OPTION' '--type limit' '--text'; do
      case "$line" in
        *"$needle"*) ;;
        *) fail "F: submitted command missing $needle -> $line" ;;
      esac
    done
    case "$line" in
      *HK.*|*JP.*) fail "F: submitted command targets a non-US symbol -> $line" ;;
    esac
  done < "$SENTINEL"
  printf 'ok: all %s recorded submissions carry account/US_OPTION/limit/text\n' "$(wc -l < "$SENTINEL" | tr -d ' ')"
else
  fail "F: no recorded submissions to inspect (C4 should have produced some)"
fi
rm -f "$SENTINEL"

printf '\n=== G. the command-surface stage can actually fail ===\n'
# Q0d/Q0e/Q0f (stage 0b) answer a question nobody thought to ask until six command names in this repo
# turned out not to exist: does the CLI have the commands our prompts call? A stage that can only print
# PASS is decoration, so the fixture is sabotaged twice here and the stage must notice both times.
verdict_of() {
  node -e '
    const j = require(process.argv[1]);
    const f = (j.findings ?? []).find((x) => x.id === process.argv[2]);
    console.log(f ? f.verdict : "MISSING");' "$1" "$2"
}
run_with_env() {   # $1 = extra env assignment, $2 = out dir
  set +e
  env PATH="$WITH_FIXTURE" $1 node "$PROBE" --underlying US.SPY --out "$2" >"/tmp/st_g.log" 2>&1
  set -e
}

run_with_env "FIXTURE_HELP_BROKEN=1" "$OUT-flatnames"
V=$(verdict_of "$OUT-flatnames/findings.json" Q0f)
[ "$V" = "FAIL" ] || fail "G1: root help was sabotaged to advertise plate-list as a command and Q0f said $V"
printf 'ok G1: Q0f goes FAIL when a swallowed flat name appears as a root\n'

run_with_env "FIXTURE_HELP_WITHOUT=sim" "$OUT-nosim"
V=$(verdict_of "$OUT-nosim/findings.json" Q0e)
[ "$V" = "FAIL" ] || fail "G2: the whole sim tree was removed from the CLI and Q0e said $V"
printf 'ok G2: Q0e goes FAIL when a depended-upon root is not a command\n'

run_with_env "X=1" "$OUT-clean"
for pair in Q0d:PASS Q0e:PASS Q0f:PASS; do
  id="${pair%%:*}"; want="${pair##*:}"; got=$(verdict_of "$OUT-clean/findings.json" "$id")
  [ "$got" = "$want" ] || fail "G3: $id expected $want against the healthy fixture, got $got"
done
printf 'ok G3: Q0d/Q0e/Q0f all PASS against a CLI that matches docs/cli_surface.md\n'
rm -rf "$OUT-flatnames" "$OUT-nosim" "$OUT-clean"

printf '\nSELFTEST PASSED\n'
printf 'fixture outputs are under probe/out/selftest/ - scratch, gitignored.\n'
printf 'REAL ANSWERS STILL REQUIRE THE ACTUAL CLI: this file tests the probe, not Moomoo.\n'
