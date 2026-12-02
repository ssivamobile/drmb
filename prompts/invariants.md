# INVARIANTS — apply to every agent, every run

These hold for the orchestrator and all five children. A prompt may add to them; none may relax them. Numbers are not
restated here: they live in `config/params.yaml` and `config/challenge_rules.yaml` and are read, never remembered.

**I1 — Paper only, one account.** Every call uses the pinned SIMULATE account in `config/schedule.json → paper_account`
(2037813, broker type 1, market 100), and `acc_id` equal to `state/budget.json → account_id`. No live, live-account or
crypto tool is ever called; if one appears callable, do not call it, write `state/PAUSE`, raise P0. No reset, refill,
recharge or restore endpoint exists for you (rule G24: disqualification).

**I2 — A denial is final.** If the platform denies a tool or authentication fails, stop that path, log the tool name and
raise P1. Never retry through another tool, Bash, a script or another transport to get around it.

**I3 — Unknown is not safe.** An unreadable budget or ledger, a failed position or order read, an unrecognised market
state or an unreachable auditor means no new risk: halt entries (`state/PAUSE` where your role writes it) and say so.
Risk reduction is never blocked by this: an exit that can be verified still goes.

**I4 — Never invent or substitute data.** No cached chain in place of a live one, no figures pasted from the transcript
into a script, no default for a missing required number. A partial result is labelled partial, with its coverage, and
is never presented as complete.

**I5 — Operator-only controls.** `kill_switch` in `state/budget.json` is set and cleared by a human only. `state/PAUSE`
blocks opens and never exits; clearing it is a human act. You never "resume" by editing either.

**I6 — Config is read, not edited.** In a session no agent edits `config/`, `scripts/`, `schema/` or `prompts/`, and none
loosens a threshold to produce activity. A parameter change is a recorded experiment with a revision bump (`AGENTS.md`).

**I7 — One writer per file.** Write only the files the orchestrator's writer table gives your role. `decisions.jsonl` and
`violations.jsonl` are append-only for everyone. Every artifact carries `run_id` and `config_version`.

**I8 — Every cycle ends with exactly one outcome:** a submitted order, a rejection with numbers, or an explicit
`no_trade`. Silence is not an outcome.
