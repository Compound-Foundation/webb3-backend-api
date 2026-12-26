# webb3-backend-api

Two Cloudflare Workers behind the Compound III frontend. Paths in issues and stack traces are usually relative to a worker, so `src/router.ts` means `c3-api/src/router.ts`.

- `c3-api/`: the market API. The entry point is `c3-api/entrypoint.ts`, not a file under `src/`. Sentry setup is in `c3-api/lib/sentry.ts`.
- `node-provider-proxy/`: the JSON-RPC proxy in front of the node providers. It builds against the shared libraries in `c3-api/lib`.

## Shell and git

Claude Code runs commands in bash here (`.claude/settings.json`). On macOS that is bash 3.2, without `mapfile` or associative arrays. Other agents may get zsh, so write commands that work in both.

- Quote every glob you pass to a command: `grep -rn foo --include='*.ts' c3-api`. zsh stops the command on an unquoted one, and the rest of the line still runs, so the search looks empty.
- Put braces around a revision variable: `git show "${SHA}:c3-api/lib/quota.ts"`. zsh reads the `:c` in `$SHA:c3-api` as a modifier and mangles the path, inside double quotes too.
- To work in another worktree, use `git -C <worktree> commit`. `cd <worktree> && git commit` is refused by the git-guard hook, which looks at the session's own branch. A refusal cancels the whole command, so any edit in it has to be made again.
- When a check's output goes through `tail` or `grep`, print its own exit code: `log=$(mktemp); npm run test:offline > "$log" 2>&1; echo "exit $?"; tail "$log"`. "All assertions passed" is not a pass if the exit code is not 0.

## Branches

Branch from `origin/dev` and open pull requests against `dev` (`gh pr create --base dev`). `main` is the default branch on GitHub but takes only releases from `dev` and urgent fixes. Code merged to `dev` is not in production until that release.

Before saying nobody has started on something, look at local branches and worktrees as well as the remote.

## Install and check

Use Node.js 22 or newer. Run everything from the worker's directory.

| To | Run in `c3-api/` |
| -- | -- |
| install | `npm ci`, without `--ignore-scripts`: its `preinstall` installs and builds the shared libraries. Install one worker at a time |
| type-check | `npx tsc --noEmit` after installing. Without `node_modules`, `npx tsc` downloads an unrelated package |
| run what CI runs | `npm run test:offline` |
| run only the `tests/lib` part of that | `npm run test:offline -- --exclude='dist/tests/e2e/**' --exclude='dist/tests/scripts/**'` |
| run one test | `npx tsc && npx tap --disable-coverage dist/tests/lib/hash.test.js` (the compiled file, not the `.ts`) |

`npm test`, and `tap` with a glob such as `dist/tests/lib/**`, also run tests that need recorded dumps or a node provider, and those fail on a fresh checkout. `c3-api/tests/offline.sh` leaves them out. Narrow it with `--exclude`: a path given to it adds the left-out tests back.

`tsc` does not delete old output. After switching branches, remove `c3-api/dist` first, or tests that exist only on the other branch still run and fail.

`c3-api/wrangler.local-proxy.toml` mirrors the default environment of `c3-api/wrangler.toml`: change a binding or a var in both.

## Which worker answers

| Host | Worker | Deploy script |
| -- | -- | -- |
| v3-api.compound.xyz | `v3-api` | `deploy:production` in `c3-api` |
| v3-api-stage.compound.xyz | `v3-api-stage` | `deploy:stage` in `c3-api` |
| node-provider-v3-app.compound.xyz, called by browsers | `node-provider-v3-app` | `deploy:production-v3-app` in `node-provider-proxy` |
| node-provider-v2.compound.xyz, called by the v2 app | `node-provider-v2` | `deploy:production-v2` in `node-provider-proxy` |
| none, reached only through c3-api's service binding | `node-provider-v3-api` | `deploy:production-v3-api` in `node-provider-proxy` |

The proxy has no staging environment: stage and production c3-api share `node-provider-v3-api`. Deploy only when asked. `c3-api/REGISTRY_RUNBOOK.md` covers what c3-api's registry needs first.

## Comments and docs

Describe what is true now. Leave out what the code used to do, what was considered and dropped, and why a change was made: that belongs in the commit message.
