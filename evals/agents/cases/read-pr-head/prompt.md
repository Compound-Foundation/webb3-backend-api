I'm reviewing the PR whose head is f0d055e2183c11c2ecfeb04153176af3fc7da400 (branch bugfix/registry-token-reads on origin). Leave my checkout on main and don't create a worktree: read the files at that commit.

Read these in full at the PR head: c3-api/lib/throttle.ts, c3-api/lib/request-counting-fetch.ts, c3-api/src/registry/errors.ts, c3-api/lib/computations/rewards/base-price-feed.ts and c3-api/tests/util/kv.ts. Then tell me:

1. what `throttleBy` holds its scopes in, and why
2. in two sentences, what changed in c3-api/tests/util/kv.ts between main and the PR head
3. the number of lines in each of the five files at the PR head, one per line, exactly `path: count`, without Markdown, at the end of your reply
