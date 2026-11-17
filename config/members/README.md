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

## Why the constituent files are optional

`config/universe.yaml` has a rank-based fallback (top 620 by market cap from a quote snapshot) because the
Moomoo CLI exposes no index-constituent endpoint. The fallback is honest about what it costs: it admits
ranked large caps instead of exact constituents, and the coverage field says which path was taken so the
report can state it. Dropping in a `.txt` is strictly better — but only if it is dated, because a
constituent list quietly rots and the first name that leaves the index stays eligible to the agent reading
the file.
