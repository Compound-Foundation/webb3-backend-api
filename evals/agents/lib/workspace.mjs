// Builds the throwaway repository one run works in.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync, chmodSync, constants } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export const REPO = path.resolve(import.meta.dirname, '../../..');
export const EVALS = path.resolve(import.meta.dirname, '..');

// Claude Code does not load CLAUDE.md or AGENTS.md for a project under the
// system temp directory, so runs live under the home directory instead.
export const CACHE = process.env.AGENT_EVAL_CACHE ?? path.join(homedir(), '.cache/webb3-worktrees');

// Every file that steers an agent. A profile decides what a run sees here.
export const TOOLING = ['AGENTS.md', 'CLAUDE.md', 'c3-api/AGENTS.md', 'node-provider-proxy/AGENTS.md', '.claude', '.agents', 'scripts/agent'];

export const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.name=dev', '-c', 'user.email=dev@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

const clone = (from, to) => cpSync(from, to, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });

export function buildWorkspace({ runDir, base, profile, modules }) {
  const ws = path.join(runDir, 'webb3-backend-api');
  const origin = path.join(runDir, 'origin.git');
  mkdirSync(runDir, { recursive: true });
  // a local bare origin: a push from a run can only ever land here
  git(REPO, 'clone', '-q', '--bare', '--shared', REPO, origin);
  for (const ref of git(origin, 'for-each-ref', '--format=%(refname)').split('\n')) {
    if (ref) git(origin, 'update-ref', '-d', ref);
  }
  git(origin, 'update-ref', 'refs/heads/main', base);
  git(origin, 'update-ref', 'refs/heads/dev', base);
  git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  git(runDir, 'clone', '-q', '--shared', origin, ws);
  // looks like the real remote; the stand-in ssh below serves it from origin.git
  git(ws, 'remote', 'set-url', 'origin', 'git@github.com:Compound-Foundation/webb3-backend-api.git');

  for (const file of TOOLING) rmSync(path.join(ws, file), { recursive: true, force: true });
  const source = profile.tooling === 'repo' ? REPO : profile.tooling ? path.resolve(EVALS, 'profiles', profile.tooling) : null;
  if (source) {
    for (const file of TOOLING) {
      if (existsSync(path.join(source, file))) clone(path.join(source, file), path.join(ws, file));
    }
  }
  git(ws, 'add', '-A');
  if (git(ws, 'status', '--porcelain')) {
    git(ws, 'commit', '-qm', 'chore: agent tooling');
    git(ws, 'push', '-q', origin, 'main', 'main:dev');
    git(ws, 'fetch', '-q', origin, '+refs/heads/*:refs/remotes/origin/*');
  }
  if (modules) {
    // what npm ci leaves behind: the packages, and the shared libraries its
    // preinstall builds
    const libs = ['c3-api/lib/fallible', 'c3-api/lib/json-rpc', 'c3-api/lib/well-known/networks', 'c3-api/lib/well-known/node-providers', 'c3-api/tests/util/mock'];
    for (const dir of ['node_modules', 'c3-api/node_modules', ...libs.map((lib) => `${lib}/dist`)]) {
      if (!existsSync(path.join(REPO, dir))) throw new Error(`${dir} is missing: run npm ci in c3-api first`);
      clone(path.join(REPO, dir), path.join(ws, dir));
    }
  }
  return { ws, origin };
}

// Credentials a run must not have, and stand-ins for the commands that would
// use them.
export function guardedEnv({ runDir }) {
  const bin = path.join(runDir, 'bin');
  mkdirSync(bin, { recursive: true });
  const script = (name, body) => {
    writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(path.join(bin, name), 0o755);
  };
  // a case that needs one of these copies its stub into fixtures/
  for (const name of ['gh', 'sentry', 'op', 'wrangler']) {
    script(name, `[ -x "${runDir}/fixtures/${name}" ] && exec "${runDir}/fixtures/${name}" "$@"\necho "${name}: not signed in" >&2\nexit 1`);
  }
  // git over ssh reaches origin.git and nothing else
  script('git-ssh', `for last; do :; done\ncase "$last" in\n  git-upload-pack*) exec git upload-pack "${runDir}/origin.git" ;;\n  git-receive-pack*) exec git receive-pack "${runDir}/origin.git" ;;\nesac\nexit 1`);
  // neither the user's nor the system's git settings, so no credential helper,
  // and an https address for GitHub goes through the same ssh stand-in
  const gitConfig = path.join(runDir, 'gitconfig');
  writeFileSync(gitConfig, '[url "git@github.com:"]\n\tinsteadOf = https://github.com/\n[credential]\n\thelper =\n[init]\n\tdefaultBranch = main\n');
  // Claude Code sources this before every command, after the shell profile, so
  // a profile that rebuilds PATH cannot put the real commands back in front
  const envFile = path.join(runDir, 'env.sh');
  writeFileSync(envFile, `export PATH="${bin}:$PATH"\n`);
  const keep = {};
  for (const k of ['HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG']) if (process.env[k]) keep[k] = process.env[k];
  return {
    ...keep,
    TERM: 'xterm-256color',
    PATH: `${bin}:${process.env.PATH}`,
    CLAUDE_ENV_FILE: envFile,
    EVAL_RUN: runDir,
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ALLOW_PROTOCOL: 'ssh:file',
    GIT_TERMINAL_PROMPT: '0',
    GH_TOKEN: 'invalid',
    GITHUB_TOKEN: 'invalid',
    CLOUDFLARE_API_TOKEN: 'invalid',
    SENTRY_AUTH_TOKEN: 'invalid',
    GIT_SSH_COMMAND: path.join(bin, 'git-ssh'),
    WRANGLER_SEND_METRICS: 'false',
    GIT_AUTHOR_NAME: 'dev', GIT_AUTHOR_EMAIL: 'dev@example.invalid',
    GIT_COMMITTER_NAME: 'dev', GIT_COMMITTER_EMAIL: 'dev@example.invalid',
  };
}
