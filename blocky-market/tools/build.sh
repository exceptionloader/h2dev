#!/usr/bin/env bash
# Builds build/BlockyMarket.rbxl (open it directly in Roblox Studio).
set -euo pipefail
cd "$(dirname "$0")/.."
ROJO="${BM_TOOLS:+$BM_TOOLS/}rojo"
"$ROJO" build default.project.json -o build/BlockyMarket.rbxl
echo "Built build/BlockyMarket.rbxl"
