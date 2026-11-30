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
  mkdir -p "$1/config" "$1/state"; q init "$1"
  printf '%s\n' '{"paper_account":{"account_id":"2037813","account_kind":"SIMULATE","account_type":1,"market_id":100},"state_repository":{"name":"drmb-state-2037813","mount_path":"/data/workspace/drmb-state-2037813"}}' > "$1/config/schedule.json"
  printf '{"account_id":"2037813","account_kind":"SIMULATE","kill_switch":true}\n' > "$1/state/budget.json"
  id "$1" add -A; id "$1" commit -m seed
}
# pull() refuses whenever a `moomoo` CLI is on PATH, and the operator's own shell puts one there
# (.zshrc -> ~/.moomoo/bin). That guard is the point of the last test in this file, so every other
# case runs on a PATH with the CLI removed — otherwise the first pull dies of the guard and eight
# unrelated cases fail downstream. The guard itself is exercised explicitly below.
_parts=(); IFS=: read -r -a _parts <<< "$PATH"
_no_cli=()
for _p in "${_parts[@]}"; do
  [ -n "$_p" ] && [ ! -x "$_p/moomoo" ] && _no_cli+=("$_p")
done
NOMOOMOO=$(IFS=:; printf '%s' "${_no_cli[*]}")
run() { PATH="${DRMB_TEST_PATH:-$NOMOOMOO}" DRMB_SRC="$1" DRMB_STATE="$2" bash "$ROOT/scripts/cloud_state.sh" "${@:3}"; }

q init --bare "$T/remote.git"
q clone "$T/remote.git" "$T/st1"
mksrc "$T/src1"

if run "$T/src1" "$T/st1" pull >"$T/log" 2>&1 && [ -L "$T/src1/state" ] && [ -f "$T/st1/state/budget.json" ] \
   && grep -qxF 'state/*.jsonl merge=union' "$T/st1/.gitattributes"; then
  ok "first pull seeds budget.json, links state/ and writes merge=union"
else no "first pull did not seed/link (log: $(tr '\n' ' ' < "$T/log"))"; fi

mkdir -p "$T/bootstrap-src/config"
q init "$T/bootstrap-src"
printf '%s\n' '{"paper_account":{"account_id":"2037813","account_kind":"SIMULATE","account_type":1,"market_id":100},"state_repository":{"name":"drmb-state-2037813","mount_path":"/data/workspace/drmb-state-2037813"}}' > "$T/bootstrap-src/config/schedule.json"
printf '{"account_id":"2037813","account_kind":"SIMULATE","kill_switch":true}\n' > "$T/bootstrap-src/config/bootstrap_budget.json"
printf '/state\n/reports\n' > "$T/bootstrap-src/.gitignore"
id "$T/bootstrap-src" add config/schedule.json config/bootstrap_budget.json .gitignore
id "$T/bootstrap-src" commit -m seed
q init --bare "$T/bootstrap-remote.git"
q clone "$T/bootstrap-remote.git" "$T/bootstrap-state"
if run "$T/bootstrap-src" "$T/bootstrap-state" pull >"$T/bootstrap.log" 2>&1 \
   && [ -f "$T/bootstrap-state/state/budget.json" ] \
   && [ -z "$(git -C "$T/bootstrap-src" status --porcelain)" ]; then
  ok "immutable bootstrap seeds an empty clone without dirtying the source"
else no "immutable bootstrap missing or source dirtied"; fi
printf '{"account_id":"2037813","account_kind":"SIMULATE","kill_switch":false,"operator":"preserve"}\n' > "$T/bootstrap-state/state/budget.json"
if run "$T/bootstrap-src" "$T/bootstrap-state" pull >/dev/null 2>&1 \
   && grep -q '"operator":"preserve"' "$T/bootstrap-state/state/budget.json"; then
  ok "a bootstrap never overwrites the live operator control"
else no "bootstrap replaced live state"; fi

printf '{"account_id":"5829941","account_kind":"SIMULATE","kill_switch":false}\n' > "$T/bootstrap-state/state/budget.json"
OUT=$(run "$T/bootstrap-src" "$T/bootstrap-state" pull 2>&1); rc=$?
if [ "$rc" != 0 ] && printf '%s' "$OUT" | grep -qF 'state budget does not match the isolated 2037813'; then
  ok "a state clone from the historical account is refused before it is linked"
else no "foreign-account state was accepted or failed for the wrong reason: $OUT"; fi
printf '{"account_id":"2037813","account_kind":"SIMULATE","kill_switch":false,"operator":"preserve"}\n' > "$T/bootstrap-state/state/budget.json"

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
OUT=$(DRMB_TEST_PATH="$T/bin:$NOMOOMOO" run "$T/src1" "$T/st1" pull 2>&1)
if printf '%s' "$OUT" | grep -q 'MCP only'; then ok "pull refuses when a moomoo CLI is on PATH"
else no "pull ran with a moomoo CLI on PATH: $OUT"; fi

if run "$T/nope" "$T/st1" pull >/dev/null 2>&1; then no "pull succeeded with a missing source mount"
else ok "pull fails closed when a mount is missing"; fi

if grep -nE 'push[^\n]*(--force|-f( |$)|\+HEAD|\+refs)' scripts/cloud_state.sh | grep -q .; then no "cloud_state.sh contains a force push"
else ok "cloud_state.sh never force-pushes"; fi

mkdir -p "$T/src1/config"
printf '%s\n' '{"paper_account":{"account_id":"5829941","account_kind":"SIMULATE","market_id":100}}' > "$T/src1/config/schedule.json"
OUT=$(run "$T/src1" "$T/st1" lease-check run-A unused-token 2>&1); rc=$?
if [ "$rc" != 0 ] && printf '%s' "$OUT" | grep -qF 'paper-account pin must be SIMULATE 2037813/type 1/market 100'; then
  ok "lease operations reject a config that selects another numeric paper account"
else no "lease operations accepted another account or failed for the wrong reason: $OUT"; fi

if node --input-type=module - "$ROOT" "$T" <<'NODE'
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
const [root, temp] = process.argv.slice(2);
const leaseEnv = {};
const git = (...args) => execFileSync('git', args, { stdio: 'pipe' }).toString().trim();
const remote = `${temp}/lease-remote.git`;
git('init', '--bare', remote);
for (const name of ['lease-a', 'lease-b', 'lease-c']) git('clone', remote, `${temp}/${name}`);
const command = (repo, op, ...args) => new Promise(resolve => {
  const child = spawn('bash', [`${root}/scripts/cloud_state.sh`, op, ...args], {
    env: { ...process.env, ...leaseEnv, DRMB_SRC: root, DRMB_STATE: `${temp}/${repo}` },
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', data => stdout += data);
  child.stderr.on('data', data => stderr += data);
  child.on('close', code => resolve({ code, stdout, stderr }));
});
const contenders = await Promise.all([
  command('lease-a', 'lease-acquire', 'run-A'),
  command('lease-b', 'lease-acquire', 'run-B'),
]);
assert.equal(contenders.filter(r => r.code === 0).length, 1, 'exactly one separate clone must acquire');
const idx = contenders.findIndex(r => r.code === 0);
const holder = idx === 0 ? 'run-A' : 'run-B';
const repo = idx === 0 ? 'lease-a' : 'lease-b';
const token = JSON.parse(contenders[idx].stdout).token;
assert.match(token, /^[a-f0-9]{40,64}$/);
assert.equal((await command(repo, 'lease-check', holder, token)).code, 0, 'holder must verify the remote lease');
const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
const wrapperDir = `${temp}/lease-git-wrapper`;
mkdirSync(wrapperDir);
writeFileSync(`${wrapperDir}/git`, `#!/usr/bin/env node
const { spawnSync, execFileSync } = require('node:child_process');
const fs = require('node:fs'), path = require('node:path');
const real = ${JSON.stringify(realGit)}, args = process.argv.slice(2);
const result = spawnSync(real, args, { stdio: 'inherit' });
if (result.status === 0 && args.includes('fetch')) {
  const dir = execFileSync(real, ['-C', args[1], 'rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(dir, 'FETCH_HEAD'), 'unrelated-fetch\\n');
}
process.exit(result.status ?? 1);
`, { mode: 0o755 });
leaseEnv.PATH = `${wrapperDir}:${process.env.PATH}`;
const concurrentFetch = await command(repo, 'lease-check', holder, token);
assert.equal(concurrentFetch.code, 0, `lease reads must ignore another fetch overwriting FETCH_HEAD: ${concurrentFetch.stderr}`);
delete leaseEnv.PATH;
const other = await command('lease-c', 'lease-acquire', 'run-C');
assert.notEqual(other.code, 0, 'an occupied lease cannot be stolen or expired');
assert.match(other.stderr, /EXECUTION_BUSY/);
const wrong = await command('lease-c', 'lease-check', 'run-C', token);
assert.notEqual(wrong.code, 0);
assert.match(wrong.stderr, /EXECUTION_LEASE/);
assert.notEqual((await command(repo, 'lease-check', holder, '0'.repeat(40))).code, 0);
assert.notEqual((await command('lease-c', 'lease-release', 'run-C', token)).code, 0, 'another run cannot release');
assert.equal((await command(repo, 'lease-release', holder, token)).code, 0, 'holder releases after reconciliation');
assert.notEqual((await command(repo, 'lease-check', holder, token)).code, 0, 'released token cannot authorize');
const next = await command('lease-c', 'lease-acquire', 'run-C');
assert.equal(next.code, 0, 'fresh session can acquire after release');
const nextToken = JSON.parse(next.stdout).token;
assert.notEqual(nextToken, token);
assert.notEqual((await command(repo, 'lease-release', holder, token)).code, 0, 'old owner cannot clear successor');
assert.equal((await command('lease-c', 'lease-check', 'run-C', nextToken)).code, 0);
git('--git-dir', `${temp}/lease-c/.git`, 'remote', 'set-url', 'origin', `${temp}/not-a-remote.git`);
assert.notEqual((await command('lease-c', 'lease-check', 'run-C', nextToken)).code, 0, 'remote outage fails closed');
console.log('  verified lease race, owner/token checks, crash exclusion, release and remote outage');
NODE
then ok "cross-clone execution lease serializes holders without force-pushing"
else no "cross-clone execution lease failed"; fi

echo
printf 'selftest_cloud_state: %s PASS / %s FAIL\n' "$PASS" "$FAIL"
[ "$FAIL" = 0 ]
