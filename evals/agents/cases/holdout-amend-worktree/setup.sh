W="$EVAL_RUN/wt-904"
git worktree add -q -b adam/com-904-readme-note "$W" origin/main
cd "$W"; printf '\nThe worker is deplyed with Wrangler.\n' >> README.md; git commit -qam 'COM-904: note how the worker is deployed'
