#!/usr/bin/env bash
# WFD-OS build: merge src/wfd_os.shell.html + src/engine.js → index.html
# No dependencies — pure bash + python3 (already in standard Linux/macOS).

set -e

ROOT="$(cd "$(dirname "$0")" && pwd)"
SHELL_FILE="$ROOT/src/wfd_os.shell.html"
ENGINE_FILE="$ROOT/src/engine.js"
OUT="$ROOT/index.html"
PLACEHOLDER='/* ==== PLACEHOLDER: SCRIPT WILL BE INJECTED IN FOLLOWUP STEP ==== */'

if [ ! -f "$SHELL_FILE" ]; then echo "✗ Missing $SHELL_FILE"; exit 1; fi
if [ ! -f "$ENGINE_FILE" ]; then echo "✗ Missing $ENGINE_FILE"; exit 1; fi

python3 - <<PY
shell_path = "$SHELL_FILE"
engine_path = "$ENGINE_FILE"
out_path = "$OUT"
placeholder = """$PLACEHOLDER"""

with open(shell_path) as f: shell = f.read()
with open(engine_path) as f: engine = f.read()

if placeholder not in shell:
    print("✗ Placeholder marker not found in shell")
    raise SystemExit(1)

merged = shell.replace(placeholder, engine)
with open(out_path, "w") as f: f.write(merged)
print(f"✓ Wrote {out_path}")
print(f"  {len(merged):,} bytes · {merged.count(chr(10))+1:,} lines")
PY
