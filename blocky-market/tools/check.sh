#!/usr/bin/env bash
# Static checks for Blocky Market.
#   BM_TOOLS=/path/to/tools tools/check.sh            -> checks all of src/
#   BM_TOOLS=/path/to/tools tools/check.sh src/server  -> checks only given paths
# BM_TOOLS must contain: rojo, luau-lsp, globalTypes.d.luau (Roblox type definitions).
# Exit code != 0 means a syntax/type error was found (lint warnings are printed but do not fail).
set -uo pipefail
cd "$(dirname "$0")/.."
TOOLS="${BM_TOOLS:?set BM_TOOLS to the folder holding rojo, luau-lsp and globalTypes.d.luau}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
"$TOOLS/rojo" sourcemap default.project.json -o "$TMP/sourcemap.json" --include-non-scripts >/dev/null || { echo "rojo sourcemap failed"; exit 2; }
"$TOOLS/rojo" build default.project.json -o "$TMP/check.rbxl" >/dev/null || { echo "rojo build failed"; exit 2; }
if [ "$#" -eq 0 ]; then set -- src; fi
OUT="$("$TOOLS/luau-lsp" analyze --sourcemap="$TMP/sourcemap.json" --definitions="$TOOLS/globalTypes.d.luau" "$@" 2>&1)"
echo "$OUT" | grep -v '^\s*$' || true
ERR=$(echo "$OUT" | grep -cE '(SyntaxError|TypeError|UnknownRequire|UnknownGlobal|UnknownSymbol)' || true)
WARN=$(echo "$OUT" | grep -vcE '(SyntaxError|TypeError|UnknownRequire|UnknownGlobal|UnknownSymbol)|^\s*$' || true)
echo "---- check summary: errors=$ERR warnings=$WARN ----"
[ "$ERR" -eq 0 ]
