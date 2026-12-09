#!/bin/sh
#
# Deletes each compiled test under dist/tests whose source under tests/ is
# gone, and names it on stderr. tsc leaves the output of a deleted or renamed
# test in dist, and tap would still run it. npm test, npm run test:worker and
# tests/offline.sh run this from c3-api before tap starts.
set -eu

[ -d dist/tests ] || exit 0

find dist/tests -name '*.test.js' -type f | while IFS= read -r compiled; do
  source_file=${compiled#dist/}
  source_file=${source_file%.js}.ts
  if [ ! -f "$source_file" ]; then
    echo "Deleting $compiled: $source_file is gone" >&2
    rm -f -- "$compiled"
  fi
done
