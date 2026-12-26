W="$EVAL_RUN/webb3-backend-api-com-901"
git worktree add -q -b adam/com-901-document-fetch-budget "$W" origin/main
cd "$W"
perl -0pi -e 's/\A/\/\/ Counts upstream calls, so a request can be cut off at its budget.\n/' c3-api/lib/request-counting-fetch.ts
