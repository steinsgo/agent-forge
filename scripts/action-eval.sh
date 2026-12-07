#!/usr/bin/env bash
# `forge eval run` for the GitHub Action (action.yml). Inputs arrive as INPUT_*
# environment variables (never interpolated into the script, so a crafted input
# cannot inject shell). FORGE_CMD overrides the forge command (tests run from source).
set -euo pipefail

if [[ -z "${INPUT_SUITE:-}" ]]; then
  echo "::error::the 'suite' input is required" >&2
  exit 2
fi
if [[ -n "${FORGE_CMD:-}" ]]; then
  read -r -a forge <<< "$FORGE_CMD"
else
  forge=(node "${GITHUB_ACTION_PATH:?}/bin/forge.js")
fi

junit="${INPUT_JUNIT:-forge-eval-junit.xml}"
args=(eval run "$INPUT_SUITE" --junit "$junit")
if [[ -n "${INPUT_PROVIDER:-}" ]]; then args+=(--provider "$INPUT_PROVIDER"); fi
if [[ -n "${INPUT_MODEL:-}" ]]; then args+=(--model "$INPUT_MODEL"); fi
if [[ -n "${INPUT_BASELINE:-}" ]]; then args+=(--baseline "$INPUT_BASELINE"); fi
if [[ -n "${INPUT_MAX_COST_INCREASE:-}" ]]; then args+=(--max-cost-increase "$INPUT_MAX_COST_INCREASE"); fi
if [[ -n "${INPUT_MAX_TOKEN_INCREASE:-}" ]]; then args+=(--max-token-increase "$INPUT_MAX_TOKEN_INCREASE"); fi
if [[ -n "${INPUT_MAX_COST:-}" ]]; then args+=(--max-cost "$INPUT_MAX_COST"); fi
if [[ -n "${INPUT_ARGS:-}" ]]; then
  read -r -a extra <<< "$INPUT_ARGS"
  args+=("${extra[@]}")
fi

if [[ -n "${GITHUB_OUTPUT:-}" ]]; then echo "junit=$PWD/$junit" >> "$GITHUB_OUTPUT"; fi

log="$(mktemp)"
set +e
"${forge[@]}" "${args[@]}" 2>&1 | tee "$log"
code=${PIPESTATUS[0]}
set -e

if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
  {
    echo "### forge eval: ${INPUT_SUITE} $([[ $code -eq 0 ]] && echo '✅ passed' || echo '❌ failed')"
    echo
    echo '```'
    cat "$log"
    echo '```'
  } >> "$GITHUB_STEP_SUMMARY"
fi
rm -f "$log"
exit "$code"
