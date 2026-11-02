---
"@revealui/config": minor
"@revealui/db": minor
"@revealui/core": minor
"@revealui/cli": minor
---

Resolve application database aliases through the shared configuration owner and
reject conflicting POSTGRES_URL/DATABASE_URL values before creating connections.
Database-only consumers can import the pure `@revealui/config/database` subpath.
Separate database roles must use explicit connection configuration.
The shared `getClient(url)` also rejects a URL that differs from its captured
identity, and unknown selectors fail instead of falling back to the shared client.
Default adapter environment lookup now uses only these shared aliases; custom
environment variable names require an explicit `envVar`.

Select embedded storage explicitly with `provider: 'pglite'` instead of
`provider: 'electric'`. Each adapter owns its embedded database; reuse the adapter
when sharing is intended, and use `pgliteDataDir` for persistent local storage.
Remote URL contents never select local storage. Disconnect drains admitted work
and closes owned resources; borrowed pools remain owned by their caller.

Generated applications require the configured PostgreSQL target instead of silently
selecting embedded storage when the URL is missing. Local PGlite remains an explicit
application choice.
