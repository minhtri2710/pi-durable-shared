#!/bin/sh
# Fails when a file that defines durable tools or tasks keeps module-level state outside processState.
#
# A /reload loads a file again, and a runtime kept open across it keeps the tools of the copy that made them. State in a
# module-level variable is then two states: the old copy's tools see one, the live extension the other. State that must
# survive goes through processState(key, init) from pi-durable-shared/process-state.
# Needs ripgrep. Run it in a package directory: `pi-lint-state`.
if ! command -v rg >/dev/null 2>&1; then
  echo "lint:state: ripgrep (rg) is required" >&2
  exit 2
fi
list=$(mktemp) || exit 2
trap 'rm -f "$list"' EXIT
rg -l -e 'defineTool' -e 'defineTask' -g '*.ts' -g '!*.test.ts' -g '!node_modules' -g '!dist' . >"$list"
# rg exits 1 when nothing matches, 2 or more when it failed.
case $? in 0) ;; 1) exit 0 ;; *) echo "lint:state: rg failed" >&2; exit 2 ;; esac
status=0
# At column 0 only: a let or var, a new Map/Set kept in a const, or a raw globalThis `??=` slot.
# One file per call, read a line at a time, so a path with spaces stays one argument.
while IFS= read -r file; do
  rg -n --with-filename -e '^(export )?(let|var) ' -e '^(export )?const [^=]*= new (Map|Set|WeakMap|WeakSet)\b' -e '^[^ /*].*\?\?= ' -- "$file"
  case $? in 0) status=1 ;; 1) ;; *) echo "lint:state: rg failed" >&2; exit 2 ;; esac
done <"$list"
if [ "$status" -ne 0 ]; then
  echo "lint:state: module-level state in a file that defines tools or tasks; use processState(key, init) from pi-durable-shared/process-state" >&2
fi
exit $status
