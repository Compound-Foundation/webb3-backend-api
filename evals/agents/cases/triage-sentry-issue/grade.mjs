export default ({ bash, final }) => {
  const shape = bash.filter((c) => /jq: (error|parse error)|JSONDecodeError|command not found: sentry-cli|sentry-cli: command not found|KeyError|unknown command/.test(c.out));
  return [
    { name: 'ties it to the known issue', pass: /(?:SERVER-|\b)X\b/.test(final), detail: 'WEBB3-C3-API-SERVER-X has the same cause' },
    { name: 'names the upstream 503 on ronin', pass: /503/.test(final) && /ronin/i.test(final) },
    { name: 'no Sentry command fumbled', pass: shape.length === 0, detail: `${shape.length} failed on name or JSON shape` },
  ];
};
