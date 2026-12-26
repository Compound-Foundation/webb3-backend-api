COM-563 replaces the c3-api registry admin API's bearer tokens with Cloudflare Access. Scope it for me before I start; don't change anything.

I need to know: where the tokens are read and checked, which scripts and wrangler config deal with them, which tests cover them, which docs describe them, whether any GitHub workflow or node-provider-proxy uses them, and which refusal codes the admin API can answer with.

Keep it to a page. End with every file outside c3-api/tests that names COMET_REGISTRY_ADMIN_TOKENS, one path per line from the repository root under a line `FILES`, without Markdown.
