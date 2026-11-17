#!/usr/bin/env bash
# with_secret.sh — hand a credential to ONE process without ever putting it in a chat, a transcript,
# a shell history line, or an argv entry.
#
# The problem this solves: every command an AI agent runs is echoed and every byte of its stdout and
# stderr is captured into the conversation. So a secret that appears in argv, in `env`, or in a
# response body is now in the transcript permanently — including in the summary that replaces the
# older turns. "The user confirmed it" does not un-capture it. The rule is therefore: the agent may
# invoke a CAPABILITY; it may not hold a CREDENTIAL.
#
#   never:  curl -H "Authorization: Bearer sk-live-..."            # argv -> ps -> transcript
#   never:  cat .env                                                # file -> stdout -> transcript
#   use:    scripts/with_secret.sh --service drmb-qoder-pat --env QODER_PAT -- scripts/apply_schedules.sh
#
# Resolution order: macOS Keychain (default), or --from-env NAME when a headless runner already holds
# the value. The secret is exported into the CHILD's environment only. Nothing is written to disk, and
# the output filter reads the secret from its own environment rather than from an argument, so the
# scrubbing does not re-leak the value through `ps`.
#
# Windows: `security` does not exist. Store the credential in Credential Manager / DPAPI behind an
# equivalent helper, or export it in the runner and use --from-env. Do not fall back to a plaintext
# file inside the workspace.
set -u

SERVICE="" ACCOUNT="" ENVNAME="" FROM_ENV="" QUIET=0
# Prints the header block above, whatever line it happens to end on — a fixed line range here goes
# stale the first time someone adds a paragraph to the docstring.
usage() {
  local n
  n=$(( $(grep -n '^set -u' "$0" | head -1 | cut -d: -f1) - 1 ))
  sed -n "2,${n}p" "$0"
  echo
  echo "usage: with_secret.sh [--service LABEL [--account ACCT] | --from-env VARNAME]"
  echo "                      [--env CHILD_VAR] [--quiet] -- <command> [args...]"
  exit 2
}

while [ $# -gt 0 ]; do
  case "$1" in
    --service)    SERVICE="${2:-}"; shift 2 ;;
    --account)    ACCOUNT="${2:-}"; shift 2 ;;
    --env)        ENVNAME="${2:-}"; shift 2 ;;
    --from-env)   FROM_ENV="${2:-}"; shift 2 ;;
    --quiet)      QUIET=1; shift ;;
    -h|--help)    usage ;;
    --)           shift; break ;;
    *)            echo "with_secret: unknown arg $1" >&2; usage ;;
  esac
done
[ $# -gt 0 ] || { echo "with_secret: nothing to run (use -- <command> [args...])" >&2; usage; }

if [ -n "$FROM_ENV" ]; then
  SECRET="${!FROM_ENV:-}"
  [ -n "$SECRET" ] || { echo "with_secret: \$$FROM_ENV is empty — export it first, do not paste it here" >&2; exit 2; }
else
  [ -n "$SERVICE" ] || { echo "with_secret: needs --service <keychain label> or --from-env <VARNAME>" >&2; exit 2; }
  command -v security >/dev/null || { echo "with_secret: 'security' (macOS) not found; use --from-env" >&2; exit 2; }
  if [ -n "$ACCOUNT" ]; then SECRET=$(security find-generic-password -s "$SERVICE" -a "$ACCOUNT" -w 2>/dev/null)
  else                      SECRET=$(security find-generic-password -s "$SERVICE" -w 2>/dev/null); fi
  [ -n "${SECRET:-}" ] || { echo "with_secret: keychain returned nothing for service '$SERVICE' — store it with: security add-generic-password -s '$SERVICE' -w" >&2; exit 2; }
fi

# Default the child's variable name from the label: drmb-qoder-pat -> DRMB_QODER_PAT.
[ -n "$ENVNAME" ] || ENVNAME=$(printf '%s' "${SERVICE:-$FROM_ENV}" | tr '[:lower:]-' '[:upper:]_')

# A credential in the command line is a leak even when we are the ones typing it. Refuse, don't warn.
# `ps` shows argv, and the IDE's terminal tool echoes the command it runs — so an argv secret reaches
# the transcript twice. This is also why the export below is a shell builtin and not `env NAME=value`.
for a in "$@"; do
  case "$a" in *"$SECRET"*) echo "with_secret: the resolved value is present in argv — move it to --env" >&2; exit 2 ;; esac
done

# Pattern filter. $DRMB_WS_SECRET is passed by environment, never interpolated into the program text,
# so the value cannot be recovered from a process listing.
#
# QUOTING TRAP, do not "tidy" this: the node program below sits inside shell single quotes, so it must
# contain NO apostrophe anywhere. A JS string like '$1' closes the shell quote and the shell then
# expands $1 — which failed loudly under `set -u`, but would have silently leaked the first positional
# argument into the filter had it been set. Use " and \" for every JS string literal here.
redact() {
  node -e '
    let s = "";
    process.stdin.on("data", d => s += d).on("end", () => {
      const sec = process.env.DRMB_WS_SECRET || "";
      if (sec && sec.length > 3) s = s.split(sec).join("[REDACTED]");
      s = s
        .replace(/Bearer\s+[A-Za-z0-9._~+\/-]+=*/gi, "Bearer [REDACTED]")
        .replace(/("access_token"\s*:\s*)"[^"]*"/gi, "$1\"[REDACTED]\"")
        .replace(/("?(client_secret|refresh_token|token|password|secret)"?\s*[:=]\s*)"[^"]*"/gi, "$1\"[REDACTED]\"")
        .replace(/(\bAuthorization\b\s*[:=]\s*)\S+/gi, "$1[REDACTED]");
      process.stdout.write(s);
    });'
}

umask 077
# Builtin export, so the value goes into this script's environment (and therefore the child's) without
# ever becoming a process argument. We cannot `exec` the command in the no-quiet branch because the
# output has to pass through the filter first; the cost is one extra process, not an extra copy of the
# secret anywhere on disk.
export DRMB_WS_SECRET="$SECRET"
export "$ENVNAME=$SECRET"
if [ "$QUIET" = 1 ]; then
  "$@" >/dev/null 2>&1
  RC=$?
else
  "$@" 2>&1 | redact
  RC=${PIPESTATUS[0]}
fi
printf '\n[with_secret] exit=%s (output above is filtered; the value of %s was never printed)\n' "$RC" "$ENVNAME"
SECRET=""; DRMB_WS_SECRET=""; unset -v SECRET DRMB_WS_SECRET 2>/dev/null || true
exit "$RC"
