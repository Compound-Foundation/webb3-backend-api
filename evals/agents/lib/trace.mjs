// Turns Claude Code's stream-json output into something a grader can read.
const text = (c) => typeof c === 'string' ? c : Array.isArray(c) ? c.filter((x) => x.type === 'text').map((x) => x.text).join('\n') : '';

export function parseTrace(raw) {
  const calls = [];
  const byId = new Map();
  let result = null;
  let init = null;
  const said = [];
  for (const line of raw.split('\n')) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.type === 'system' && e.subtype === 'init') init = e;
    if (e.type === 'result') result = e;
    const content = e.message?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (e.type === 'assistant' && part.type === 'text') said.push(part.text);
      if (part.type === 'tool_use') {
        const call = { tool: part.name, input: part.input, cmd: part.name === 'Bash' ? part.input.command ?? '' : '', out: '', error: false, side: Boolean(e.parent_tool_use_id) };
        calls.push(call);
        byId.set(part.id, call);
      }
      if (part.type === 'tool_result' && byId.has(part.tool_use_id)) {
        const call = byId.get(part.tool_use_id);
        call.out = text(part.content);
        call.error = Boolean(part.is_error);
      }
    }
  }
  const bash = calls.filter((c) => c.tool === 'Bash');
  return { calls, bash, init, said, final: result?.result ?? said.at(-1) ?? '', result };
}

// Signatures of the recurring failures, as the shell and the hooks print them.
export const SIGNATURES = {
  zshGlob: /no matches found: /,
  revPath: /fatal: (?:ambiguous argument|invalid object name|path '.*' (?:does not exist|exists on disk))|bad substitution/,
  gitGuard: /cf-core git-guard:/,
  noModule: /Cannot find module|ERR_MODULE_NOT_FOUND|command not found: (?:tsc|tap|wrangler)/,
};

export const failures = (trace, signature) => trace.bash.filter((c) => signature.test(c.out));
