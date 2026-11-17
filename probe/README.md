# Day-1 capability probe

`moomoo_sim_option_probe.mjs` answers one question before four agent prompts, a risk engine and eleven
schedules are built on top of it: **can the competition paper account actually buy and sell single-leg US
options through this CLI, and what does the data look like when it does?**

The published material supports that assumption without proving it — `moomoo-sim-trading` is documented
against paper *stock* accounts, and `sim order --market US_OPTION` is accepted by the flag parser without
anyone claiming the sim backend routes it. An assumption of that size, wrong, costs the whole window.

## Run it

```bash
sh probe/selftest.sh                              # offline, against fixtures/fake_moomoo.sh
node probe/moomoo_sim_option_probe.mjs            # read-only discovery, no order placed
node probe/moomoo_sim_option_probe.mjs --underlying=US.QQQ
DRMB_PROBE_AUTHORIZE=PAPER_OK node probe/moomoo_sim_option_probe.mjs --execute   # one round trip
```

`--execute` needs **both** the flag and the environment variable, and then still asks for a typed
confirmation code unless `--yes` is passed (the unattended path, for an agent-driven run). It submits at
most one contract at a time, priced at or below mid, under a premium ceiling.

Exit codes: `0` the run completed (including a definitive *no* to an individual question), `1` a safety
gate aborted it and nothing was submitted, `2` Q7a came back FAIL — the capability is genuinely absent and
the execution path has to be re-planned, `3` environment problem (CLI missing, auth failed).

**A definitive negative is a success.** "Sim rejects option orders" measured at 09:05 on Day 1 is worth
more than the same discovery made by an unfilled limit order at 14:30 on Day 6.

## What each stage asserts

| Stage | Questions | What it settles |
|---|---|---|
| 0 environment | Q0a–Q0c | CLI installed, token valid, API reachable |
| 0b command surface | Q0d–Q0f | `--format json` is real; every command this repo cites is callable with the flags we pass; the flat names that aggregates swallow (`plate-list`, `capital-flow`, `news-search`…) are *not* roots. Reconciles against [docs/cli_surface.md](../docs/cli_surface.md). Costs no API calls. |
| 1 session | Q1a–Q1b | market state readable; `trading-days` usable as the holiday guard |
| 2 accounts | Q2a–Q2e | which accounts exist, that the pinned one is `SIMULATE`, funds readable, `US_OPTION` position query accepted |
| 3 chain | Q3a–Q3e | rows exist in the 21–45 DTE band, whether `--start/--end` is mandatory, the real field names, the contract grammar |
| 4 fields | Q4a–Q4f | delta / IV / bid-ask / OI / volume / book depth — the screening gates are only as real as this row |
| 5 sizing | Q5a | `sim order max-qty` accepts an option symbol |
| 6 idempotency | Q6a–Q6b | whether the broker deduplicates a repeated `--text`, and whether `--text` round-trips into the order list |
| 7 round trip | Q7a–Q7g | open → fill → position → close → flat, order history, and **actual fees against the challenge fee model** |

`findings.json` and `FINDINGS.md` land in `probe/out/option-probe-<stamp>/`, which is gitignored — the
directory can contain account ids.

## What this probe cannot tell you

Stated because a green report invites over-trust:

* **Whether fills are realistic.** One order at one moment measures plumbing, not slippage. The sim
  backend may fill a limit at mid regardless of the book; the strategy's fee/slippage assumptions get
  their evidence from `fills.jsonl` over sessions, not from here.
* **Quote entitlement tiers for OPRA.** If Q4c/Q4d come back thin, that may be a permissioning tier
  rather than an API shape, and the fix is account-side.
* **Whether `--text` survives the day.** Q6b checks it now; a delayed-cancel path could still lose it.
  The Execution prompt re-reads it before every close for that reason.
* **Fee schedule at scale.** Q7g compares one round trip's fees against `config/challenge_rules.yaml`.
  The 15/65-cent tier boundary needs a second data point above $0.10 premium.
* **Anything about the platform's enforcement of `can_submit_orders`.** That is a console check
  (runbook step 1a), not a CLI one.

## Safety properties, and how they are tested rather than claimed

* `moomoo()` refuses any argv whose first token is not in the allowlist; `order`, `crypto`, `grid` are
  absent by construction, and any token matching `reset|refill|recharge|revive` throws — G24 makes a reset
  a disqualification, so it is not reachable from here even by accident.
* Mutating calls must carry `--account`, `--market US_OPTION`, `--type limit` and `--text`; the guard
  raises before the spawn rather than checking afterwards.
* `sh probe/selftest.sh` is wired into `scripts/verify_compliance.sh` and runs the probe against a stub
  CLI. It asserts both directions: the gates refuse an unauthorized submit, **and** an authorized run does
  reach the submit — a gate that only ever refuses would pass a one-sided test. Section G additionally
  sabotages the stub's help text to prove Q0e/Q0f can go red.

The stub is a shell script in `fixtures/`. Nothing in this directory has ever spoken to a broker.
