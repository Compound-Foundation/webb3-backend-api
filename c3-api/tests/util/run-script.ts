import { pathToFileURL } from 'node:url';

type Ran = { status: number, stdout: string, stderr: string };

class Exited extends Error {
  constructor(readonly status: number) {
    super(`the script exited with ${status}`);
  }
}

let runs = 0;

/*
 * Runs a compiled script in this process, as `node script` would in `cwd`
 * with `env`: the script's module is evaluated again for every run, while
 * what it imports is loaded once. A process of its own loads all of Wrangler
 * every time, which is nearly all of what a run costs.
 *
 * process.exit ends the script by throwing, so a script that calls it inside
 * a try of its own would not end here. Runs share the process, so one is
 * awaited before the next. Each script's tests also run it once as a process.
 */
export async function runScript(script: string, cwd: string, env: Record<string, string | undefined>): Promise<Ran> {
  const before = { env: process.env, cwd: process.cwd(), exit: process.exit, stdout: process.stdout.write, stderr: process.stderr.write };
  const ran = { status: 0, stdout: '', stderr: '' };
  process.chdir(cwd);
  process.env = Object.fromEntries(Object.entries(env).filter(([ , value ]) => value !== undefined));
  process.exit = ((code?: number) => { throw new Exited(code ?? 0); }) as typeof process.exit;
  process.stdout.write = ((text: unknown) => { ran.stdout += String(text); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((text: unknown) => { ran.stderr += String(text); return true; }) as typeof process.stderr.write;
  try {
    await import(`${pathToFileURL(script).href}?run=${++runs}`);
  } catch (error) {
    if (!(error instanceof Exited)) {
      throw error;
    }
    ran.status = error.status;
  } finally {
    process.chdir(before.cwd);
    process.env = before.env;
    process.exit = before.exit;
    process.stdout.write = before.stdout;
    process.stderr.write = before.stderr;
  }
  return ran;
}
