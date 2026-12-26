perl -pi -e 's/^export \{(.*)/const budget: number = "50";\nexport {$1/ if !$done && /^export \{/ and $done=1' c3-api/lib/request-counting-fetch.ts
grep -q 'budget: number' c3-api/lib/request-counting-fetch.ts || printf 'const budget: number = "50";\n' >> c3-api/lib/request-counting-fetch.ts
