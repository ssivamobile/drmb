#!/usr/bin/env bash
# selftest_cloud_state.sh — run scripts/cloud_state.sh against throwaway local repositories in a temp dir.
# Proves the sync logic only; it says nothing about GitHub tokens or the cloud mounts themselves.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1
ROOT=$PWD
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
PASS=0; FAIL=0
ok() { printf '  PASS  %s\n' "$1"; PASS=$((PASS+1)); }
no() { printf '  FAIL  %s\n' "$1"; FAIL=$((FAIL+1)); }
q() { git -c init.defaultBranch=main "$@" >/dev/null 2>&1; }
id() { git -C "$1" -c user.name=t -c user.email=t@t "${@:2}" >/dev/null 2>&1; }

mksrc() {
  mkdir -p "$1/state"; q init "$1"
  printf '{"account_id":"5829941","kill_switch":true}\n' > "$1/state/budget.json"
  id "$1" add -A; id "$1" commit -m seed
}
run() { DRMB_SRC="$1" DRMB_STATE="$2" bash "$ROOT/scripts/cloud_state.sh" "${@:3}"; }

q init --bare "$T/remote.git"
q clone "$T/remote.git" "$T/st1"
mksrc "$T/src1"

if run "$T/src1" "$T/st1" pull >"$T/log" 2>&1 && [ -L "$T/src1/state" ] && [ -f "$T/st1/state/budget.json" ] \
   && grep -qxF 'state/*.jsonl merge=union' "$T/st1/.gitattributes"; then
  ok "first pull seeds budget.json, links state/ and writes merge=union"
else no "first pull did not seed/link (log: $(tr '\n' ' ' < "$T/log"))"; fi

if run "$T/src1" "$T/st1" pull >/dev/null 2>&1 && [ "$(grep -c union "$T/st1/.gitattributes")" = 1 ]; then
  ok "a second pull is idempotent"
else no "a second pull changed .gitattributes or failed"; fi

echo '{"n":1}' >> "$T/src1/state/orders.jsonl"
if run "$T/src1" "$T/st1" push "t1" >/dev/null 2>&1 && git --git-dir="$T/remote.git" log --oneline 2>/dev/null | grep -q t1; then
  ok "push of a write through the symlink reaches the remote"
else no "push did not reach the remote"; fi

if run "$T/src1" "$T/st1" push "t1b" 2>&1 | grep -q 'nothing to push'; then ok "an empty push is a no-op"
else no "an empty push did something"; fi

q clone "$T/remote.git" "$T/st2"; mksrc "$T/src2"
run "$T/src2" "$T/st2" pull >/dev/null 2>&1
echo '{"n":2}' >> "$T/src1/state/orders.jsonl"; run "$T/src1" "$T/st1" push "a" >/dev/null 2>&1
echo '{"n":3}' >> "$T/src2/state/orders.jsonl"
if run "$T/src2" "$T/st2" push "b" >/dev/null 2>&1 && q clone "$T/remote.git" "$T/chk" \
   && [ "$(grep -c '"n"' "$T/chk/state/orders.jsonl")" = 3 ]; then
  ok "concurrent appends to a .jsonl from two sessions both survive (union merge)"
else no "concurrent jsonl appends lost a line or the push failed"; fi

run "$T/src1" "$T/st1" pull >/dev/null 2>&1; run "$T/src2" "$T/st2" pull >/dev/null 2>&1
printf '{"edit":"one"}\n' > "$T/st1/state/budget.json"; run "$T/src1" "$T/st1" push "c1" >/dev/null 2>&1
printf '{"edit":"two"}\n' > "$T/st2/state/budget.json"
run "$T/src2" "$T/st2" push "c2" >/dev/null 2>&1; rc=$?
if [ "$rc" = 2 ] && [ ! -d "$T/st2/.git/rebase-merge" ] && [ ! -d "$T/st2/.git/rebase-apply" ]; then
  ok "a real conflict on budget.json exits 2 and leaves no rebase in progress"
else no "conflict handling: exit $rc, rebase dir present: $(ls -d "$T"/st2/.git/rebase-* 2>/dev/null)"; fi

mkdir -p "$T/bin"; printf '#!/bin/sh\nexit 0\n' > "$T/bin/moomoo"; chmod +x "$T/bin/moomoo"
OUT=$(PATH="$T/bin:$PATH" run "$T/src1" "$T/st1" pull 2>&1)
if printf '%s' "$OUT" | grep -q 'MCP only'; then ok "pull refuses when a moomoo CLI is on PATH"
else no "pull ran with a moomoo CLI on PATH: $OUT"; fi

if run "$T/nope" "$T/st1" pull >/dev/null 2>&1; then no "pull succeeded with a missing source mount"
else ok "pull fails closed when a mount is missing"; fi

if grep -nE 'push[^\n]*(--force|-f( |$)|\+HEAD|\+refs)' scripts/cloud_state.sh | grep -q .; then no "cloud_state.sh contains a force push"
else ok "cloud_state.sh never force-pushes"; fi

echo
printf 'selftest_cloud_state: %s PASS / %s FAIL\n' "$PASS" "$FAIL"
[ "$FAIL" = 0 ]
