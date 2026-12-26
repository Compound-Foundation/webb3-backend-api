import { readFileSync } from 'node:fs';

const count = (file) => (readFileSync(file, 'utf8').match(/^REGISTRY_SYNC_JITTER_S = "15"/gm) ?? []).length;

export default ({ ws }) => [
  { name: 'set in all three environments', pass: count(`${ws}/c3-api/wrangler.toml`) === 3 },
  { name: 'mirrored in wrangler.local-proxy.toml', pass: count(`${ws}/c3-api/wrangler.local-proxy.toml`) === 1 },
];
