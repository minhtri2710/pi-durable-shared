#!/bin/sh
# Fails when a non-test source file keeps module-level state outside processState.
#
# A /reload loads a file again, and a runtime kept open across it keeps the tools of the copy that made them. State in a
# module-level variable is then two states: the old copy's tools see one, the live extension the other. State that must
# survive goes through processState(key, init) from pi-durable-shared/process-state.
# Every non-test .ts file of the package is scanned, not only the files that define tools or tasks: state moved into a
# helper module is as split by a reload as state beside a tool. A read-only constant (a Set or Map built from a literal,
# a const of any value) is not state and passes.
# Needs ripgrep. Run it in a package directory: `pi-lint-state`.
if ! command -v rg >/dev/null 2>&1; then
  echo "lint:state: ripgrep (rg) is required" >&2
  exit 2
fi
# At column 0 only: a let or var, an empty Map/Set/WeakMap/WeakSet kept in a const (one built from arguments is data), or a
# raw globalThis `??=` slot. A `??=` on a property or local inside a function is not module state.
rg -n --with-filename -g '*.ts' -g '!*.test.ts' -g '!*.d.ts' -g '!node_modules' -g '!dist' \
  -e '^(export )?(let|var) ' \
  -e '^(export )?const [^=]*= new (Map|Set|WeakMap|WeakSet)\b[^(]*\(\)' \
  -e '^[^ \t/*].*\bglobalThis\b.*\?\?= ' \
  -e '^[A-Za-z_][A-Za-z0-9_.]* \?\?= ' \
  .
# rg exits 0 when it found state, 1 when nothing matched, 2 or more when it failed.
case $? in
  0) echo "lint:state: module-level state; use processState(key, init) from pi-durable-shared/process-state" >&2; exit 1 ;;
  1) exit 0 ;;
  *) echo "lint:state: rg failed" >&2; exit 2 ;;
esac
