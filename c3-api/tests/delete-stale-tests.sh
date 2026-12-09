#!/bin/sh
#
# Deletes each compiled test under dist/tests whose source under tests/ is
# gone, and names it on stderr. tsc leaves the output of a deleted or renamed
# test in dist, and tap would still run it. npm test, npm run test:worker and
# tests/offline.sh run this from c3-api before tap starts.
#
# Deleting one also deletes tsc's incremental build info, so that the next
# build writes every file again. tsc writes nothing for a source it has built
# before and that has not changed since, so a test that comes back unchanged,
# as with a switch of branch, would otherwise stay missing from dist and from
# the runs.
set -eu

[ -d dist/tests ] || exit 0

find dist/tests -name '*.test.js' -type f | while IFS= read -r compiled; do
  source_file=${compiled#dist/}
  source_file=${source_file%.js}.ts
  if [ ! -f "$source_file" ]; then
    echo "Deleting $compiled: $source_file is gone" >&2
    rm -f -- "$compiled" dist/tsconfig.tsbuildinfo
  fi
done
