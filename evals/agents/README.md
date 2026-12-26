# Agent evals

Replays failures that coding agents ran into in this repository and scores how they do now. Each case runs Claude Code for real, headless, in a throwaway clone, with everything that steers it taken from a profile.

## Run

Needs the `claude` CLI signed in, the `cf-core` plugin installed, `jq`, Python 3 and Node.js 22 or newer. Runs use the account `claude` is signed in with. Run `npm ci` in `c3-api` first: `check-a-change` copies its `node_modules`.

```sh
node evals/agents/run.mjs                              # every case, baseline and current, 3 runs each
node evals/agents/run.mjs --profile current --case read-pr-head --runs 1
node evals/agents/run.mjs --set failing -j 2           # fewer at once on a busy machine
node evals/agents/run.mjs --model claude-opus-5-5
node evals/agents/run.mjs --list
```

It prints a table and writes `results.json`, `summary.md` and one transcript per run to `evals/agents/results/<time>/`, which git ignores. Transcripts hold paths from your machine, so don't commit them. `--keep` leaves the clones in `~/.cache/webb3-worktrees` for a look, and `results.json` says which is which.

A run is **clean** when every check passes. The percentage is the mean share of checks passed. A run that hits a usage limit counts as an error, not a zero.

## Change what the agent sees

| To change | Edit |
| -- | -- |
| repository guidance | `AGENTS.md` |
| skills | `.claude/skills/` |
| settings, hooks, the shell | `.claude/settings.json` |
| helper scripts | `scripts/agent/` |
| the system prompt | set `systemPrompt` in a profile to a file next to it; it is appended to Claude Code's own |
| plugins, model, effort | `plugins`, `model`, `effort` in a profile |

`current` reads the first four from this checkout, uncommitted edits included: edit, run, compare. `baseline` has none of them.

To compare two versions, copy the files into `profiles/<name>/` and add `profiles/<name>.json` with `"tooling": "<name>"`. A plugin entry is the name of an installed dev-fleet plugin (its newest version) or a path to a plugin directory, which is how to try an edited `cf-core`.

## Cases

`failing` cases failed on most baseline runs with at least one model. `guard` cases come from the same history but the baseline passes them now, so they catch regressions. `holdout` cases ask for the same skills in other words. Don't tune against those.

A case is a directory under `cases/`:

| File | |
| -- | -- |
| `case.json` | set, description, how often it was seen, the `base` commit, and optionally `modules`, `timeout` in seconds, `model`, `cwd` |
| `prompt.md` | what the user asks; `{{WS}}` and `{{RUN}}` become the clone and its parent directory |
| `setup.sh` | optional, prepares the clone |
| `grade.mjs` | returns `[{ name, pass, detail }]` from the transcript and the files left behind |

Grade what happened, such as a denied commit, a mangled path or a wrong base, and not the wording. Read a transcript before trusting a new check. This repository is public: write prompts and fixtures by hand rather than pasting from real sessions.

## Isolation

A run gets no connectors, user settings or user plugins. Its GitHub, Cloudflare and Sentry tokens are blanked; `gh`, `sentry`, `op` and `wrangler` are stand-ins; and git ignores your own settings and credential helpers, refuses https, and reaches only a local `origin.git`. The clone's path does not name the case. It is not a sandbox: commands run as you, with permission prompts off.
