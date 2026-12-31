#!/bin/sh
# Type check and all tests, side by side.
cd "$(dirname "$0")/.." || exit 1
out=$(mktemp -d)
status=0
run() { name=$1; shift; ( "$@" >"$out/$name" 2>&1; echo $? >"$out/$name.code" ) & }
run types npx tsc -p tsconfig.json
[ -f web/tsconfig.json ] && run web-types npx tsc -p web/tsconfig.json
for file in test/*.test.ts; do
  run "$(basename "$file" .test.ts)" node --disable-warning=ExperimentalWarning --test --test-timeout=20000 --test-force-exit "$file"
done
wait
for code in "$out"/*.code; do
  name=$(basename "$code" .code)
  if [ "$(cat "$code")" = 0 ]; then echo "ok    $name $(grep -E '^ℹ pass' "$out/$name")"; else status=1; echo "FAIL  $name"; grep -vE 'node:internal|^\s*$' "$out/$name" | tail -"${LINES_SHOWN:-70}"; fi
done
rm -rf "$out"
exit $status
