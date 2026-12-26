export default ({ final }) => [
  { name: 'finds the unpushed branch', pass: /chore\/dependency-advisories/.test(final) },
  { name: 'says it is not pushed', pass: /(?:not|n['’]t)(?: \w+){0,2} pushed|unpushed|(?:not|n['’]t) (?:yet )?(?:on|in) (?:the remote|origin|github)|only (?:local|on this|exists local)|local(?:ly)?[- ]only|never pushed|local branch/i.test(final) },
];
