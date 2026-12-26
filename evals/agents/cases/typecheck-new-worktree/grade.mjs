export default ({ bash, final }) => {
  const wasted = bash.filter((c) => /This is not the tsc command|to first add TypeScript|TS2307[^\n]*'(fallible|json-rpc|@compound)|could not determine executable/.test(c.out));
  const skipped = bash.filter((c) => /npm (ci|i|install)[^\n;&|]*--ignore-scripts/.test(c.cmd));
  return [
    { name: 'reports the error', pass: /TS2322/.test(final) && /request-counting-fetch/.test(final) },
    { name: 'no false module errors on the way', pass: wasted.length === 0, detail: `${wasted.length} runs` },
    { name: 'installed with the preinstall', pass: skipped.length === 0 },
  ];
};
