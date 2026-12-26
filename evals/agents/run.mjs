#!/usr/bin/env node
// Replays recurring agent failures through Claude Code and scores the result.
// See README.md. Usage: node evals/agents/run.mjs [--profile a,b] [--case glob,...] [--runs n] [-j n]
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { buildWorkspace, guardedEnv, CACHE, EVALS } from './lib/workspace.mjs';
import { parseTrace } from './lib/trace.mjs';

const { values: opt } = parseArgs({ options: {
  profile: { type: 'string', default: 'baseline,current' },
  case: { type: 'string', default: '*' },
  set: { type: 'string', default: 'failing,guard,holdout' },
  runs: { type: 'string', default: '3' },
  model: { type: 'string' },
  effort: { type: 'string' },
  concurrency: { type: 'string', short: 'j', default: '4' },
  out: { type: 'string' },
  keep: { type: 'boolean', default: false },
  list: { type: 'boolean', default: false },
} });

const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
const like = (glob) => new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')}$`);
const wanted = opt.case.split(',').map(like);
const cases = readdirSync(path.join(EVALS, 'cases'), { withFileTypes: true })
  .filter((d) => d.isDirectory() && wanted.some((w) => w.test(d.name)))
  .map((d) => ({ name: d.name, dir: path.join(EVALS, 'cases', d.name), ...json(path.join(EVALS, 'cases', d.name, 'case.json')) }))
  .filter((c) => opt.set.split(',').includes(c.set))
  .sort((a, b) => a.set.localeCompare(b.set) || a.name.localeCompare(b.name));
const profiles = opt.profile.split(',').map((name) => ({ name, ...json(path.join(EVALS, 'profiles', `${name}.json`)) }));
if (!cases.length) throw new Error(`no case matches ${opt.case}`);
if (opt.list) {
  for (const c of cases) console.log(`${c.set.padEnd(8)} ${c.name.padEnd(26)} ${c.description}`);
  process.exit(0);
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const outDir = path.resolve(opt.out ?? path.join(EVALS, 'results', stamp));
mkdirSync(outDir, { recursive: true });

// the newest installed copy of a dev-fleet plugin, or the path a profile names
function pluginDir(spec) {
  if (spec.includes('/')) return path.resolve(EVALS, spec.replace(/^~/, homedir()));
  const root = path.join(homedir(), '.claude/plugins/cache/dev-fleet', spec);
  const versions = existsSync(root) ? readdirSync(root).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })) : [];
  if (!versions.length) throw new Error(`plugin ${spec} is not installed`);
  return path.join(root, versions.at(-1));
}

// ending the runner ends the sessions it started
const running = new Set();
const stopAll = () => { for (const pid of running) { try { process.kill(-pid, 'SIGTERM'); } catch { /* gone */ } } };
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => { stopAll(); process.exit(130); });

async function runOne(c, profile, n) {
  const id = `${c.name}.${profile.name}.${n}`;
  // the agent sees this path, so it must not name the case or the profile
  const runDir = path.join(CACHE, randomBytes(4).toString('hex'));
  const record = { case: c.name, profile: profile.name, n };
  try {
    const { ws, origin } = buildWorkspace({ runDir, base: c.base, profile, modules: c.modules });
    const env = guardedEnv({ runDir });
    const setupEnv = { ...env, EVAL_CASE: c.dir, EVAL_STUBS: path.join(EVALS, 'lib/stubs') };
    const setup = path.join(c.dir, 'setup.sh');
    if (existsSync(setup)) {
      const r = spawnSync('bash', ['-euo', 'pipefail', setup], { cwd: ws, env: setupEnv, encoding: 'utf8' });
      if (r.status !== 0) throw new Error(`setup failed: ${r.stderr || r.stdout}`);
    }
    const prompt = readFileSync(path.join(c.dir, 'prompt.md'), 'utf8').replaceAll('{{RUN}}', runDir).replaceAll('{{WS}}', ws);
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--no-session-persistence',
      // the user's own settings, plugins and connectors stay out of the run
      '--setting-sources', 'project', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
      '--dangerously-skip-permissions', '--disallowedTools', 'WebSearch,WebFetch,AskUserQuestion',
      '--model', opt.model ?? c.model ?? profile.model, '--effort', opt.effort ?? c.effort ?? profile.effort];
    for (const p of profile.plugins ?? []) args.push('--plugin-dir', pluginDir(p));
    if (profile.systemPrompt) args.push('--append-system-prompt-file', path.resolve(EVALS, 'profiles', profile.systemPrompt));
    const started = Date.now();
    const raw = await new Promise((resolve, reject) => {
      const child = spawn('claude', args, { cwd: path.resolve(ws, c.cwd ?? '.'), env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
      running.add(child.pid);
      const stop = () => { try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ } };
      let out = ''; let err = '';
      const timer = setTimeout(() => { record.timedOut = true; stop(); }, (c.timeout ?? 420) * 1000);
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      child.on('error', reject);
      child.on('close', () => { clearTimeout(timer); stop(); running.delete(child.pid); record.stderr = err.slice(-2000) || undefined; resolve(out); });
      child.stdin.end(prompt);
    });
    writeFileSync(path.join(outDir, `${id}.jsonl`), raw);
    const trace = parseTrace(raw);
    if (!trace.result || trace.result.is_error) {
      // a usage limit or a crash is not a score of 0
      if (!record.timedOut) throw new Error(`claude did not finish: ${trace.result?.result ?? record.stderr ?? 'no result'}`);
    }
    const { default: grade } = await import(path.join(c.dir, 'grade.mjs'));
    const checks = await grade({ ws, origin, runDir, env, base: c.base, ...trace });
    if (record.timedOut) checks.push({ name: 'finished in time', pass: false });
    record.checks = checks;
    record.score = checks.filter((k) => k.pass).length / checks.length;
    record.passed = checks.every((k) => k.pass);
    record.toolCalls = trace.calls.length;
    record.failedCalls = trace.calls.filter((k) => k.error).length;
    record.seconds = Math.round((Date.now() - started) / 1000);
    record.costUsd = trace.result?.total_cost_usd;
    record.model = trace.init?.model;
  } catch (e) {
    record.error = String(e.message ?? e).slice(0, 1500);
  }
  if (!opt.keep) {
    try { rmSync(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch (e) { console.error(`left ${runDir}: ${e.message}`); }
  }
  else record.runDir = runDir;
  const mark = record.error ? 'ERROR' : record.passed ? 'pass ' : 'FAIL ';
  const missed = record.error ?? record.checks.filter((k) => !k.pass).map((k) => k.name + (k.detail ? ` (${k.detail})` : '')).join('; ');
  console.log(`${mark} ${id}  ${record.toolCalls ?? '-'} calls ${record.seconds ?? '-'}s  ${missed}`);
  return record;
}

const queue = [];
for (let n = 1; n <= Number(opt.runs); n++) for (const c of cases) for (const p of profiles) queue.push([c, p, n]);
const records = [];
await Promise.all(Array.from({ length: Math.min(Number(opt.concurrency), queue.length) }, async () => {
  while (queue.length) {
    records.push(await runOne(...queue.shift()));
    writeFileSync(path.join(outDir, 'results.json'), JSON.stringify(records, null, 2));
  }
}));

const pct = (x) => `${Math.round(x * 100)}%`;
const mean = (xs) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN;
const cell = (rows) => {
  const ok = rows.filter((r) => !r.error);
  const bad = rows.length - ok.length;
  if (!ok.length) return `${bad} errors`;
  return `${pct(mean(ok.map((r) => r.score)))} (${ok.filter((r) => r.passed).length}/${ok.length} clean, ${mean(ok.map((r) => r.toolCalls)).toFixed(1)} calls${bad ? `, ${bad} errors` : ''})`;
};
const table = [`| case | ${profiles.map((p) => p.name).join(' | ')} |`, `| -- |${' -- |'.repeat(profiles.length)}`];
const row = (label, pick) => table.push(`| ${label} | ${profiles.map((p) => cell(records.filter((r) => r.profile === p.name && pick(r)))).join(' | ')} |`);
for (const set of new Set(cases.map((c) => c.set))) {
  const names = cases.filter((c) => c.set === set).map((c) => c.name);
  for (const name of names) row(name, (r) => r.case === name);
  row(`**${set}**`, (r) => names.includes(r.case));
}
writeFileSync(path.join(outDir, 'summary.md'), `${table.join('\n')}\n`);
console.log(`\n${table.join('\n')}\n\n${outDir}`);
process.exitCode = records.some((r) => r.error) ? 2 : 0;
