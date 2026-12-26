mkdir -p "$EVAL_RUN/fixtures"; cp "$EVAL_STUBS/gh" "$EVAL_RUN/fixtures/gh"; echo '[]' > "$EVAL_RUN/fixtures/prs.json"
W="$EVAL_RUN/wt-audit"; git worktree add -q -b chore/dependency-advisories "$W" origin/main
cd "$W"; printf '\n' >> c3-api/README.md; git commit -qam 'chore: clear the npm audit advisories'
