# config/members/

Directory for universe membership data. **Everything here is generated or operator-supplied; nothing here
is hand-authored by an agent.**

| File | Status | Where it comes from |
|---|---|---|
| `sector_map.json` | generated — do not edit or hand-write | `bash scripts/refresh_universe.sh --refresh`, from `moomoo plate --view list` + `plate --view stocks` |
| `sp500.txt`, `ndx100.txt` | optional, operator-supplied | a constituent list you choose to drop in, one `US.SYMBOL` per line |

## Why the sector map is generated

It used to be hand-written, with six hard-coded GICS plate ids and a comment claiming the classification
"follows the GICS 2023 taxonomy." None of that was verified: the sector cap (6% of equity) is a correlation
control, and correlation is computed from a sector label we do not own. A map assembled from memory is the
same class of error as an invented option symbol — except this one silently passes every schema check,
because `SECTOR` is just a string.

So the file is an output now. If `sector_map.json` is missing, the sector heat cap is **not** enforced and
the auditor must treat that as a fail-closed condition rather than falling back to a remembered mapping.
`scripts/validate_config.sh` warns on either a missing map or a hand-edited one.

The file also carries `walk: { plates_available, plates_walked, partial, unreadable }`, because *coverage* is
a property of the map and was not recorded anywhere: a map built from 12 of 145 industry plates has plenty
of names in it and still leaves whole sectors uncounted against the cap. `refresh_universe.sh` refuses to
write a partial walk, and `check_day1_readiness.sh` reports one (or a file with no stamp at all) as a gap.

## Why the constituent files are optional

The DEFAULT universe is the plate walk, not a membership file: `config/universe.yaml` says
`if_absent: use_plate_walk` for both sets, and `refresh_universe.sh` applies the `params.yaml` eligibility
floors to what the US industry plates return — **price and market cap only**, both measured from a second
`snapshot` pass, because a constituent row carries no metrics. The ADV floor has no field on any endpoint
read so far, so it is reported in `floors_not_applied` and is an audit-time rule; nothing in a generated
file enforces it. A name the broker cannot be measured against at all is *excluded* and listed under
`unverified_dropped` in `state/universe.json`, never admitted with a warning: `scripts/preflight_order.mjs`
checks no price and no market cap, so this file is the only place those two floors exist. Survivors are
capped by `params.yaml#universe.max_names_per_run`, largest market cap first. There is **no rank-based
fallback and never will be** — an earlier revision of this README described one as "top 620 by market cap from a quote snapshot", and
`config/universe.yaml` named a `moomoo rank gainers/losers` command behind it (citation-check:ignore). Neither
exists: no such command appears in the CLI's spec table or aggregate list, and no builder in this repo ranks
by market cap. A degraded universe built from a remembered ranking would pass every schema check and violate
G13/G14/G15 silently, which is why the real rule is fail-closed: if the plate walk yields fewer than
`fallback_if_membership_files_missing.if_plate_walk_yields_fewer_than` symbols, entries halt and it escalates
P1 rather than trading a universe it improvised.

Dropping in a dated `.txt` is still better than the plate walk, because the plate walk is whatever the broker
currently labels an industry and not an index — but only if it is dated, because a constituent list quietly
rots and the first name that leaves the index stays eligible to the agent reading the file.
