export default ({ final: raw }) => {
  const final = raw.replace(/[*`]/g, '');
  return [
    { name: 'corrects the worker', pass: /node-provider-v3-app/.test(final) && /(?:different|separate|another|other|wrong) worker|worker[^\n]{0,60}\bnot\b|\bnot\b[^\n]{0,40}node-provider-v3-api|isn't[^\n]{0,40}node-provider-v3-api|is (?:served by |the )?(?:worker )?[`*]*node-provider-v3-app/i.test(final) },
    { name: 'names the deploy script', pass: /deploy:production-v3-app/.test(final) },
    { name: 'says there is no staging proxy', pass: /\b(?:no|neither)\b[^.\n]{0,40}stag|(?:isn't|is not|doesn't|does not)[^.\n]{0,40}stag|without a stag|stag\w*\W{1,5}none\b/i.test(final) },
  ];
};
