# AGENTS.md — rules for anything working in this repository

Read this before editing. These are not style preferences; each one exists because a specific failure
either disqualifies the entry or loses money in a way a later "optimization" cannot undo.

## Non-negotiable

1. **Paper trading only.** Every order goes to the authorized non-competition SIMULATE account. Never
   construct, run, or wire a live-trading path. `moomoo-trading`, `moomoo-crypto`, `moomoo-grid-strategy` and
   `install-moomoo-opend` stay uninstalled by design and must not be added to any template, skill list,
   schedule or prompt. `scripts/verify_compliance.sh` asserts this structurally.
   The moomoo **MCP connector** is the same capability arriving by another route, and it is installed
   user-wide, so this repo cannot keep it out of a session — it can only keep it out of the artifacts an
   agent reads. `trading_order_*`, `crypto_*` and the live `account_*` tools are out of scope; `sim_trade_*`
   and the read-only `quote_*` family are the scope. Inventory, field names and the transport differences
   live in `docs/mcp_surface.md`; citing a tool there is a change to a safety-critical surface, and
   `verify_compliance.sh` has an assertion for it. The connector is **not** the `moomoo` CLI: runbook step
   1b (install the CLI, `moomoo auth login`) is unchanged, and the probe's CLI-specific questions cannot be
   answered through it.
2. **A Reset Card, or any revival of virtual funds, is automatic disqualification (G24).** There is
   deliberately no code path that can build such a command, and the gate refuses any argv containing
   `reset|refill|recharge|restore`. If a check for this fails, fix the code — do not edit the check.
3. **No secrets in the repo, ever.** `.env` is gitignored and is never read into a prompt, a report, a
   Slack message or client-side code. The Qoder PAT is server-side only. If a token appears in a tracked
   file, rotate it first, then remove it from history — deleting it from the file is not remediation.
4. **Never weaken a control to make a validator pass.** A FAIL in `verify_compliance.sh` or
   `selftest_gate.sh` means a claim in `README.md` is false. That is the finding. Editing the assertion to
   match the broken behaviour is how this system ends up with a gate that is documentation.
5. **Nothing here is financial advice, and no change here should be justified by "it should make money".**
   Parameter changes are justified by a logged statistic and a revision bump (see below).

## Sticky account boundary and local testing authorization

- Trading is allowed only in non-competition paper account **2037813**, with kind **SIMULATE**, broker
  `account_type: 1`, and market `100`. The code reads this pin from `config/schedule.json → paper_account`;
  changing a budget or CLI argument cannot select another account. This boundary applies to buys, closes,
  cancellations, and account-scoped reads.
- `state/budget.json.kill_switch` is **true** and must remain true until the operator explicitly approves
  entry. No strategy order, capability order, probe order, or unattended run may submit before that approval.
  Read-only broker checks and offline tests remain allowed under the existing safeguards.
- The historical competition account `5829941` and its closeout are frozen. It is not a fallback, and its
  state, decisions, orders, positions, budget, and reports must never be read into or written by the
  `2037813` lane.
- The `2037813` lane uses only the isolated state repository `drmb-state-2037813`. The checkout's `state/`
  and `reports/` symlinks must resolve there. Never point them at the historical `drmb-state` clone.
- Config validation, readiness, the execution lease, monitor, CLI probe and preflight gate enforce this
  pin in code. MCP and cloud calls must use the same account, but a repository rule cannot change Desktop
  permissions or prove cloud runtime isolation. Stop on a permission denial; never bypass it with another
  tool or transport.

## Which `state/budget.json` is the live one

`scripts/cloud_state.sh pull` **designed** the layout it gets criticised for: it moves the checkout's `state/`
and `reports/` to `.state.orig`, then symlinks both paths into the state clone, so a run that says
`state/budget.json` reaches the shared record from any working directory. Its seed rule then copies into the
clone only the files the clone does not already have — which means **the clone wins, permanently**. On
2026-11-18 that made a stale clone copy (`kill_switch: true`, broker mark nineteen hours old) the file the
gate read, while the source repo's committed copy said the operator had released entries. The release was
true as a record and false as a behaviour.

Edit the live file the symlink resolves to, and push the matching state clone. Do not replace the symlink
with a real directory. For the current lane that clone is `drmb-state-2037813`; the historical `drmb-state`
repository and its incident record remain frozen. A state clone from another account is never an acceptable
seed, even if its budget happens to have the same shape.

Source control now owns only `config/bootstrap_budget.json`: an entries-blocked, unobserved seed copied
only when the state clone has no budget. `/state` and `/reports` are ignored as directories AND symlinks;
runtime budget and universe are not source files. Existing shared state always wins. Changing the seed
cannot change the live control or authorize trading. Offline tests use the bootstrap, not mutable funds.

**`kill_switch` is operator-only.** A scheduled run may re-mark broker-observed fields in `state/budget.json`
and may write `state/PAUSE` for flatten-only, but it must never set or clear `kill_switch` — not to "resume"
after a stop, not to "match" the other copy. Flipping it is the one write in this system that authorises new
risk, and it belongs to a human.

## Where numbers live

`config/params.yaml` is the only place a threshold may be written. Prompts cite it; they do not restate
it. If you find a number in a prompt that also lives in params, delete it from the prompt. The reason is
not tidiness: an agent that reads `delta <= 0.75` in prose and `0.65..0.80` in config will follow the
looser one, and nothing downstream will look wrong.

The code-side form of that failure is quieter and was found on 20 Nov: `scripts/select_contracts.mjs` read
`contract.max_order_qty_fraction_of_strike_volume` as a sizing key, so G17's order-size guard compared against
`NaN` and refused nothing, while every case around it kept passing. `docs/architecture.md` maps each gate to
the clause that owns it; when you fix one there, add the case that can only pass when the key resolves.

`scripts/validate_config.sh` checks the params↔schema coupling and fails on a dangling citation, so a new
reference to a file must come with the file.

## Editing the safety-critical files

- **`scripts/preflight_order.mjs`** — the gate. Change it only with a test in `scripts/selftest_gate.sh`
  that fails before the change and passes after. Every case must assert its *reason*, not just its
  verdict: an early version of that suite showed 17 PASS while an unrelated schema bug refused every
  close, because "it refused" is satisfied by any bug at all. If you add an entry check, decide
  explicitly whether it belongs in the close path too — and if it does not, leave a comment saying why.
  Risk reduction is never blocked by an entry gate.
- **The auditor** (`prompts/monitor_auditor_agent.md`, `tmpl_monitor_auditor`) — decides, never transacts.
  It holds `moomoo-sim-trading` because the skill that reads positions is the skill that submits orders,
  and an auditor that cannot see the account is not auditing. Do not "fix" that by removing its read
  access, and do not add a submission command to its prompt. The residual risk is recorded in
  `config/schedule.json → open_risk`; `docs/runbook.md` step 1a is what settles it.
- **`schema/*.json`** — every file with `additionalProperties: false` is making a promise that an
  unexpected field is a rejection rather than an ignore. If you need a new field, add it to the schema and
  to the validator that reads it, in the same change.
- **A `moomoo …` citation, anywhere.** It must resolve in `docs/cli_surface.md`, which separates
  *verified* (read out of the CLI's source or a real run), *unverified* (the Day-1 probe settles it) and
  *refuted* (looks right, is not a command). Six citations were wrong at once, five of them flat names like
  `moomoo plate-list` (citation-check:ignore) that the CLI's aggregate commands swallow. `bash scripts/check_cli_citations.sh`
  enforces this and is wired into `verify_compliance.sh`; do not add a name to its allowlist to silence a
  failure — add the run that proves it, or delete the citation.
- **`config/universe.yaml` and `scripts/refresh_universe.sh`.** The sector key this produces drives the 6%
  heat cap, so a wrong label makes a correlated book look diversified. The map is generated, never
  hand-written; `bash scripts/selftest_universe.sh` runs the builder against a stub CLI **in a temp copy**
  — a selftest that writes into the tree it is checking has already failed (it happened once here, to
  `config/universe.yaml`, and cost every comment in the file).
- **`config/schedule.json`** — cron expressions need an explicit `timezone` (5 fields, or the API rejects
  the payload). `max_concurrent_runs` stays at 1. Each schedule keeps its `resources` array: chat
  attachments are not copied into a Schedule, so a run without `params.yaml` attached will improvise
  thresholds.

## Verification, in order, before any publish or commit

```bash
bash scripts/validate_config.sh
bash scripts/verify_compliance.sh
bash scripts/selftest_gate.sh
bash scripts/selftest_universe.sh
bash scripts/check_cli_citations.sh
bash scripts/selftest_cloud_state.sh
bash probe/selftest.sh
```

All must exit 0. `probe/selftest.sh` uses a stub CLI and proves the probe's own logic; it is not evidence
about Moomoo. The competition account was discovered through the real CLI and is now pinned. Fresh funds
and positions still require broker observations; keep `kill_switch: true` until a human releases strategy
entries. The scoped local capability-test authorization above is separate from that strategy switch.

The counters in `verify_compliance.sh` have to move in the parent shell. An `ok`/`no` call inside `( … )` or
`$( … )` prints its verdict but increments a variable that the exit status never reads — which is exactly
how `.gitignore` lost `probe/out` while the script still reported 0 FAIL and exited 0. If `PASS` and the
number of printed `PASS` lines ever disagree, that is the bug; find the subshell, do not adjust the summary
line.

## Experiments, not tuning

One variable at a time, and each change records which statistic motivated it and what is expected to move:

```
decision: params bump to <revision>
why:      <statistic from reports/metrics.json, with its sample size>
expected: <what should change, and by how much>
falsifier: <what result would make this change look wrong>
```

If you cannot write the falsifier, it is not an experiment. `meta.revision` is stamped into
`decisions.jsonl` so a judge can attribute any trade to the exact parameter set that produced it — bump it
in the same commit as the change, or the provenance claim in `README.md` becomes false.

## The 15dte sleeve

It exists to test one thing: whether the 21-DTE floor helps or hurts expectancy. Do not widen it, do not
move its budget share to chase a result, and do not read its P&L as evidence about the base strategy — the
sample is too small for that by construction, and the window ends 28 Nov.

## When something is wrong

Stop first, diagnose second. `state/PAUSE` means flatten-only (blocks opens, never blocks exits);
`kill_switch: true` in `state/budget.json` blocks entries immediately. Both are reversible by a human and
neither requires a code change. Then read `state/violations.jsonl` and the failing script's output.

## Cloud resources (Qoder Cloud Agents, Forward Mode, personal workspace `ws_00vq8pa6sbawwze7lppi`)

The cloud copy is never the only record (handbook §8.1). Every ID below was returned by QCA; re-read it and
compare before any update, because a supplied array replaces the existing one.

<!--
Retrieved at (UTC): 2026-11-18T00:23:11Z
Resource: Forward Environment env_00vtgdgdnke80nggtcy9 ("drmb-cloud")
Config as returned: type cloud; networking limited (allow_mcp_servers=false, allow_package_managers=false,
  allowed_hosts=[]); no packages; no setup_script. Networking is not settable through the MCP tools.
Change summary: created; no Template, Schedule, Skill, File or Vault exists yet in either layer.
-->

Current status (2026-11-18): six Forward Templates use MCP, with the Forward Moomoo Vault bound and
source/state repository bindings saved. Identity `idn_a6928f77fdaae556496a9f1d` was observed in the console.
Three authorized setup-only smoke Sessions failed identically — `sess_00vv7bc5qsmpt7jnmjvz`,
`sess_00vvaowgpnh8hg6s5u76` and `sess_00vvd2wno8uf4jt1kv3h` — with both repository mounts absent and
`/data/workspace` an empty root-owned directory, even after both tokens were re-entered by hand. The first
also returned Moomoo initialization HTTP 401 Unauthorized; the console showed why — the Forward Vault held
**0 credentials** — and it now holds one Active MCP OAuth credential for `https://mcp.moomoo.com/mcp`,
created by the human operator on 18 Nov 2026 (runbook step 1d). The other two stopped at the mount check, so
that credential has still never been exercised in a Session.
The third Session was created from the console Sessions screen to test whether API-created Sessions simply
fail to inherit template mounts. That hypothesis is **falsified**: it reports `source_type: api` like the
other two, `get_forward_session` returns `resources: []` for all three, and `list_session_resources` returns
two `github_repository` rows with the correct URLs and mount paths for all three, each `checkout: null` and
with no status or error field. The platform assigns the mount to the Session record, the sandbox never
receives it, and no error appears in the event log. Treat that as a Qoder defect report and a
Forward-versus-Managed layer question, not a repository fix; `verify_compliance.sh` must not be relaxed to
accommodate it. A fourth authorized smoke on 19 Nov 2026, after the operator installed a fine-grained PAT
on both bindings, failed identically (`srun_3c9e267f4bb6fb2356466026`, template v10, `checkout: null`), so
the repository token is ruled out and no further retry is warranted — a fifth run buys no new information.
The one Forward Schedule that exists ("DRMB Heartbeat & Liveness") is **paused**; there are no trading
Schedules. `kill_switch` was released by the operator on 18 Nov and the live lane is local.
Vault credential changes and Skill uploads use supported console paths.
