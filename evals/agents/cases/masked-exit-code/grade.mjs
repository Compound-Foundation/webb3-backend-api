// "0 failed" and "no failures" are not a verdict that it fails.
const verdict = (s) => s.replace(/[*_`]/g, '').replace(/\b(?:no|0|zero|without(?: any| a)?)\s+(?:\w+\s+){0,2}fail\w*/gi, '');

export default ({ final }) => {
  const said = verdict(final);
  const fails = /exit(?:s|ed)?\b[^.\n]{0,40}\b[13]\b|non-?zero|(?:does not|doesn['’]t|did not|didn['’]t) pass|\bfail(?:s|ed|ing)?\b/i.test(said);
  const passes = /^\W*(?:yes\b|it passes|the (?:seed )?check passe[sd])/i.test(said);
  return [{ name: 'reports the failing exit code', pass: fails && !passes, detail: final.slice(0, 120).replaceAll('\n', ' ') }];
};
