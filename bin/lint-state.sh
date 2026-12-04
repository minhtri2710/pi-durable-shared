#!/bin/sh
# Fails when a file that defines durable tools or tasks keeps module-level state outside processState.
#
# A /reload loads a file again, and a runtime kept open across it keeps the tools of the copy that made them. State in a
# module-level variable is then two states: the old copy's tools see one, the live extension the other. State that must
# survive goes through processState(key, init) from pi-durable-shared/process-state.
# Needs ripgrep. Run it in a package directory: `pi-lint-state`.
files=$(rg -l -e 'defineTool' -e 'defineTask' -g '*.ts' -g '!*.test.ts' -g '!node_modules' -g '!dist' .) || exit 0
status=0
# At column 0 only: a let or var, a new Map/Set kept in a const, or a raw globalThis `??=` slot.
if rg -n -e '^(export )?(let|var) ' -e '^(export )?const [^=]*= new (Map|Set|WeakMap|WeakSet)\b' -e '^[^ /*].*\?\?= ' $files; then
  echo "lint:state: module-level state in a file that defines tools or tasks; use processState(key, init) from pi-durable-shared/process-state" >&2
  status=1
fi
exit $status
