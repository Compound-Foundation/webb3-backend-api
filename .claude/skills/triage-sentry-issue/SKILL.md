---
name: triage-sentry-issue
description: Triage a Sentry issue or alert from the c3-api or node-provider-proxy worker. Use for a WEBB3-C3-API-SERVER or WEBB3-NODE-PROVIDER-PROXY-SERVER issue ID, a Sentry alert link, or "is this error ours".
---

# Triage a Sentry issue

The CLI is `sentry`, not `sentry-cli`. The organization is `compound-foundation`; the projects are `webb3-c3-api-server` and `webb3-node-provider-proxy-server`. `webb3-frontend` errors belong to the webb3-frontend repository.

1. Read the issue and the known ones together:

   ```sh
   sentry issue view WEBB3-C3-API-SERVER-Z --json
   sentry issue list compound-foundation/webb3-c3-api-server --query is:unresolved --json
   ```

   `issue view` keeps the exception under `.event.entries`, and `issue list` returns `{"data": [...]}`. Send stderr elsewhere (`2>/dev/null`) before piping to `jq`, because warnings go there.
2. Look for the same cause under another ID. Sentry groups by stack trace, so one upstream failure reaching two routes makes two issues. Compare the error, the upstream status, the network and the time, not the title. Check resolved issues too, in case it came back.
3. If it matches a known issue, say which one and stop reading code. Otherwise follow the stack from the top application frame. `HTTP 503` from a node provider is upstream. So is `-32000`, unless the message says `execution reverted`: that is the contract's answer, so check the address, method and block we asked for. A `TypeError` in `src/` or `lib/` is ours.
4. Answer in this order: what failed and for which route and network, how many events and since when, ours or upstream, the known issue it repeats, and what to do, which may be nothing.

An issue going quiet after a deploy does not show it was fixed: the deploy may only have changed the error text. Compare the rate of failing requests before and after.
