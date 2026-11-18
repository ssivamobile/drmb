#!/usr/bin/env bash
# check_sim_account_flag.sh — every account-scoped broker call written in a prompt must pin the account.
#
# Why: the CLI's --account defaults to "first simulated account", which on this machine is the HK paper
# account (546005), not the competition account. A prompt that omits the flag reads the wrong equity and
# positions, and a submit without it lands outside the book the organizers audit (G25). Nothing at runtime
# stops an agent from following a prompt that leaves it out, so the omission is checked structurally here.
#
# Rule: for each code span that starts with `moomoo sim <verb>` (a span runs to the next backtick and may
# wrap across lines), the span must contain --account. `sim account list` is exempt: it takes no flag, it
# is how the id is found. Prose that merely names a verb without the `moomoo` prefix is not a call.
#
# MCP rule: a prompt that names an account-scoped `sim_trade_*` tool (anything but sim_trade_account_list)
# must state the pin `acc_id` = `state/budget.json → account_id`. The MCP tools take acc_id as a plain
# argument, so an agent that is never told which account to use will pick one.
#
# Usage: check_sim_account_flag.sh [dir]   (default: prompts; the dir argument exists for the selftest)
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1
DIR=${1:-prompts}

node -e '
  const fs = require("node:fs"), path = require("node:path");
  const dir = process.argv[1];
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".md")).map((f) => path.join(dir, f));
  const bad = []; let calls = 0;
  for (const f of files) {
    const text = fs.readFileSync(f, "utf8");
    const re = /moomoo sim (order (?:buy|sell|cancel|list|history)|position|account (?:funds|list))\b[^`]*/g;
    let m;
    while ((m = re.exec(text))) {
      if (m[1] === "account list") continue;
      calls++;
      if (!/--account\b|\s-a\s/.test(m[0])) {
        const line = text.slice(0, m.index).split("\n").length;
        bad.push(`${f}:${line}  moomoo sim ${m[1]}`);
      }
    }
  }
  const PIN = /`acc_id` = `state\/budget\.json → account_id`/;
  let mcpFiles = 0;
  for (const f of files) {
    const text = fs.readFileSync(f, "utf8");
    const scoped = [...new Set((text.match(/\bsim_trade_[a-z_]+/g) || []).filter((n) => n !== "sim_trade_account_list"))];
    if (!scoped.length) continue;
    mcpFiles++; calls += scoped.length;
    if (!PIN.test(text)) bad.push(`${f}  names ${scoped.join(", ")} but never states the acc_id pin`);
  }
  if (!calls) { console.log("FAIL found no `moomoo sim` or account-scoped sim_trade_* calls to check — the pattern no longer matches the prompts"); process.exit(1); }
  if (bad.length) { console.log("FAIL these calls do not pin the account (CLI: --account; MCP: the acc_id pin):"); bad.forEach((b) => console.log("  " + b)); process.exit(1); }
  console.log(`ok   ${calls} account-scoped calls in ${files.length} prompts (${mcpFiles} via MCP) all pin the account`);
' "$DIR"
