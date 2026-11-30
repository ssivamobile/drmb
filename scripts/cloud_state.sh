#!/usr/bin/env bash
# cloud_state.sh — sync state/ and reports/ between the cloud sandbox and the isolated drmb-state-2037813 repository.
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
ST=${DRMB_STATE:-/data/workspace/drmb-state-2037813}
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
  if [ -f "$ST/state/budget.json" ]; then
    node -e '
      const fs=require("node:fs");
      const pin=JSON.parse(fs.readFileSync(process.argv[1],"utf8")).paper_account;
      const budget=JSON.parse(fs.readFileSync(process.argv[2],"utf8"));
      if(pin?.account_id!=="2037813"||pin.account_kind!=="SIMULATE"||Number(pin.account_type)!==1||pin.market_id!==100)
        process.exit(2);
      if(String(budget.account_id)!==pin.account_id||budget.account_kind!==pin.account_kind)
        process.exit(3);
    ' "$SRC/config/schedule.json" "$ST/state/budget.json" || die "state budget does not match the isolated 2037813 paper-account policy"
  fi
  if [ ! -e "$ST/state/budget.json" ] && [ -f "$SRC/config/bootstrap_budget.json" ]; then
    node -e 'const b=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if(b.kill_switch!==true) process.exit(1)' "$SRC/config/bootstrap_budget.json" || die "bootstrap must block entries"
    cp "$SRC/config/bootstrap_budget.json" "$ST/state/budget.json"
  fi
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

lease() {
  node - "$SRC" "$ST" "$@" <<'NODE'
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const [src, state, operation, holder, token] = process.argv.slice(2);
const ref = 'refs/heads/drmb-runtime-lease';
const fail = (message) => { console.error(message); process.exit(1); };
if (!/^[A-Za-z0-9_-]{1,128}$/.test(holder || '')) fail('EXECUTION_LEASE: a unique run id is required');
const pin = JSON.parse(fs.readFileSync(`${src}/config/schedule.json`, 'utf8')).paper_account;
if (pin?.account_id !== '2037813' || pin.account_kind !== 'SIMULATE' || Number(pin.account_type) !== 1 || pin.market_id !== 100) fail('EXECUTION_LEASE: paper-account pin must be SIMULATE 2037813/type 1/market 100');
const stateBudget = `${state}/state/budget.json`;
if (fs.existsSync(stateBudget)) {
  const budget = JSON.parse(fs.readFileSync(stateBudget, 'utf8'));
  if (String(budget.account_id) !== pin.account_id || budget.account_kind !== pin.account_kind) {
    fail('EXECUTION_LEASE: state budget belongs to another account; never reuse a foreign state clone');
  }
}
const git = (args, input) => execFileSync('git', ['-C', state, ...args], {
  input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 'drmb-agent',
    GIT_AUTHOR_EMAIL: 'drmb-agent@users.noreply.github.com', GIT_COMMITTER_NAME: 'drmb-agent',
    GIT_COMMITTER_EMAIL: 'drmb-agent@users.noreply.github.com' },
}).trim();
function readLease() {
  try { git(['ls-remote', '--exit-code', '--heads', 'origin', ref]); }
  catch (e) {
    if (e.status === 2) return null;
    fail('EXECUTION_LEASE: remote unavailable');
  }
  // Every fetch in this clone writes one shared FETCH_HEAD, so a concurrent run's fetch can land between
  // ours and the read. Fetch into a ref owned by this process and read that oid instead.
  const scratch = `refs/drmb-lease-read/${process.pid}-${randomUUID()}`;
  try {
    git(['fetch', '--quiet', '--no-tags', 'origin', `${ref}:${scratch}`]);
    const oid = git(['rev-parse', scratch]);
    const data = JSON.parse(git(['show', `${oid}:lease.json`]));
    const keys = ['version', 'holder', 'account_id', 'changed_at', 'nonce'];
    if (Object.keys(data).length !== keys.length || keys.some(k => !(k in data)) || data.version !== 1
        || data.account_id !== pin.account_id || !Number.isFinite(Date.parse(data.changed_at))
        || typeof data.nonce !== 'string' || !data.nonce
        || (data.holder !== null && !/^[A-Za-z0-9_-]{1,128}$/.test(data.holder))) {
      fail('EXECUTION_LEASE: invalid remote lease');
    }
    return { oid, data };
  } catch { fail('EXECUTION_LEASE: remote lease unreadable'); }
  finally { try { git(['update-ref', '-d', scratch]); } catch { /* a leftover scratch ref is inert */ } }
}
const current = readLease();
if (operation === 'lease-acquire') {
  if (current && current.data.holder !== null) fail('EXECUTION_BUSY: another run holds the lease; never expire or steal it');
} else if (!current || current.data.holder !== holder || current.oid !== token) {
  fail('EXECUTION_LEASE: holder or token does not match the remote lease');
}
if (operation === 'lease-check') {
  console.log(JSON.stringify({ holder, token: current.oid, account_id: pin.account_id }));
  process.exit(0);
}
const data = { version: 1, holder: operation === 'lease-acquire' ? holder : null,
  account_id: pin.account_id, changed_at: new Date().toISOString(), nonce: randomUUID() };
try {
  const blob = git(['hash-object', '-w', '--stdin'], JSON.stringify(data));
  const tree = git(['mktree'], `100644 blob ${blob}\tlease.json\n`);
  const parent = current ? ['-p', current.oid] : [];
  const oid = git(['commit-tree', tree, ...parent, '-m', operation]);
  // Competing transitions share a parent; only one can fast-forward the remote ref.
  git(['push', '--quiet', 'origin', `${oid}:${ref}`]);
  const observed = readLease();
  if (observed?.oid !== oid) fail('EXECUTION_LEASE: transition result uncertain; stop and reconcile');
  console.log(JSON.stringify({ holder: data.holder, token: oid, account_id: pin.account_id }));
} catch { fail('EXECUTION_LEASE: transition failed or uncertain; do not retry blindly'); }
NODE
}

case "${1:-}" in
  pull) pull ;;
  push) shift; push "$@" ;;
  lease-acquire|lease-check|lease-release) lease "$@" ;;
  *) die "usage: cloud_state.sh pull | push \"<msg>\" | lease-acquire <run_id> | lease-check <run_id> <token> | lease-release <run_id> <token>" ;;
esac
