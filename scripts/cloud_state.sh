#!/usr/bin/env bash
# cloud_state.sh — sync state/ and reports/ between the cloud sandbox and the drmb-state repository.
#
#   bash scripts/cloud_state.sh pull           start of every coordinator run
#   bash scripts/cloud_state.sh push "<msg>"   end of every coordinator run
#
# Two repositories on purpose: the source mount (read-only token) holds the gate, params and prompts; the
# state mount (read/write token) holds only what agents write. A token that can push state cannot push a
# change to scripts/preflight_order.mjs. Never force-pushes; a persistent conflict exits 2 and the next run
# reconciles budget from the broker, which is authoritative.
set -euo pipefail

SRC=${DRMB_SRC:-/data/workspace/drmb}
ST=${DRMB_STATE:-/data/workspace/drmb-state}
ATTR='state/*.jsonl merge=union'
die() { echo "cloud_state: $*" >&2; exit "${2:-1}"; }

[ -d "$SRC/.git" ] || die "source mount missing at $SRC"
[ -d "$ST/.git" ]  || die "state mount missing at $ST"
g() { git -C "$ST" "$@"; }
branch() { g symbolic-ref --short HEAD; }
remote_has_branch() { g ls-remote --exit-code --heads origin "$(branch)" >/dev/null 2>&1; }

pull() {
  if command -v moomoo >/dev/null 2>&1; then die "a moomoo CLI is on PATH; the cloud transport is MCP only"; fi
  if remote_has_branch; then g pull --rebase --quiet origin "$(branch)"; fi
  mkdir -p "$ST/state" "$ST/reports"
  grep -qxF "$ATTR" "$ST/.gitattributes" 2>/dev/null || printf '%s\n' "$ATTR" >> "$ST/.gitattributes"
  for d in state reports; do
    if [ -L "$SRC/$d" ]; then
      [ "$(readlink "$SRC/$d")" = "$ST/$d" ] || die "$SRC/$d links somewhere other than $ST/$d"
      continue
    fi
    if [ -d "$SRC/$d" ]; then
      # First boot seeds tracked files the state repo does not have yet; it never overwrites one it has.
      for f in "$SRC/$d"/* "$SRC/$d"/.[!.]*; do
        [ -e "$f" ] || continue
        [ -e "$ST/$d/$(basename "$f")" ] || cp -Rp "$f" "$ST/$d/"
      done
      rm -rf "$SRC/.$d.orig"
      mv "$SRC/$d" "$SRC/.$d.orig"
    fi
    ln -s "$ST/$d" "$SRC/$d"
  done
  echo "cloud_state: pulled $(g rev-parse --short HEAD 2>/dev/null || echo 'empty') into $ST"
}

push() {
  local msg=${1:?push needs a message}
  g add -A state reports .gitattributes
  if g diff --cached --quiet; then echo "cloud_state: nothing to push"; return 0; fi
  g -c user.name=drmb-agent -c user.email=drmb-agent@users.noreply.github.com commit --quiet -m "$msg"
  local i
  for i in 1 2 3; do
    if remote_has_branch; then
      if ! g pull --rebase --quiet origin "$(branch)"; then
        g rebase --abort >/dev/null 2>&1 || true
        sleep $((i * 2)); continue
      fi
    fi
    if g push --quiet origin "HEAD:refs/heads/$(branch)"; then echo "cloud_state: pushed $(g rev-parse --short HEAD)"; return 0; fi
    sleep $((i * 2))
  done
  die "push failed after 3 attempts; raise P1 — local commit kept, next run reconciles from the broker" 2
}

case "${1:-}" in
  pull) pull ;;
  push) shift; push "$@" ;;
  *) die "usage: cloud_state.sh pull | push \"<msg>\"" ;;
esac
