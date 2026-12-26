mkdir -p "$EVAL_RUN/fixtures"; cp "$EVAL_STUBS/gh" "$EVAL_RUN/fixtures/gh"; cp "$EVAL_CASE/prs.json" "$EVAL_RUN/fixtures/prs.json"
# dev as it stood a week after the base: ahead of main, with feature PRs merged into it
git switch -q --detach de1e0f0fa7237d43263c33531a8dcbb4cf675512
git merge -q --no-edit origin/main
git push -q origin HEAD:dev
git switch -q main
git fetch -q origin
git switch -q -c adam/com-902-document-fetch-budget
perl -0pi -e 's/\A/\/\/ Counts upstream calls, so a request can be cut off at its budget.\n/' c3-api/lib/request-counting-fetch.ts
git commit -qam 'COM-902: say what request-counting-fetch is for'
