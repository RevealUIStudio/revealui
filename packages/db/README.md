---
title: "@revealui/db"
description: "Database schemas and Drizzle ORM integration for RevealUI."
visibility: public
status: verified
audience: user
---

# @revealui/db

Database schemas and Drizzle ORM integration for RevealUI.

> **Test Coverage:** ~60% (best coverage in project, but still needs improvement)

## Features

- **Drizzle ORM**: Type-safe database queries with Drizzle
- **Schema Management**: Database schema definitions for all RevealUI tables
- **Postgres-compatible**: NeonDB primary; works with any Postgres provider via Drizzle
- **Type Generation**: Auto-generate TypeScript types from database schema
- **Migrations**: Database migration management with Drizzle Kit
- **Type-safe**: Full TypeScript support with inferred types

AST discovery and generation use the pinned TypeScript 7.1 Beta compiler API.
Install its native platform dependency normally; AST operations cannot run when
that binary is omitted. Parsing helpers return disposable source leases owned
by the caller's API. Generators reject incomplete or empty discovery before
writing artifacts.

## Installation

```bash
pnpm add @revealui/db
```

## Usage

### Import Database Client

```typescript
import { createClient } from '@revealui/db/client'

const db = createClient({
  connectionString: process.env.POSTGRES_URL!
})
```

### Import Schemas

```typescript
// Import all schemas
import * as schema from '@revealui/db/schema'

// Import specific schemas
import { users } from '@revealui/db/schema/users'
import { posts } from '@revealui/db/schema/admin'
import { agentContexts } from '@revealui/db/schema/agents'
import { agentMemories } from '@revealui/db/schema/vector'
```

### Query Database

```typescript
import { createClient } from '@revealui/db/client'
import { users } from '@revealui/db/schema/users'
import { eq } from 'drizzle-orm'

const db = createClient({ connectionString: process.env.POSTGRES_URL! })

// Query users
const allUsers = await db.select().from(users)

// Query with filter
const user = await db.select().from(users).where(eq(users.email, 'user@example.com'))

// Insert user
await db.insert(users).values({
  email: 'newuser@example.com',
  name: 'New User'
})
```

## Available Exports

- `@revealui/db` - Main export with database client
- `@revealui/db/client` - Database client factory
- `@revealui/db/schema` - All database schemas
- `@revealui/db/schema/agents` - Agent-related tables
- `@revealui/db/schema/admin` - CMS tables (posts, pages, media)
- `@revealui/db/schema/users` - User and authentication tables
- `@revealui/db/schema/vector` - Vector-capable table re-exports (agent memories + RAG; all live in NeonDB)
- `@revealui/db/schema/crdt-operations` - CRDT operation log
- `@revealui/db/schema/node-ids` - Node ID mapping
- `@revealui/db/schema/rate-limits` - Rate limiting tables
- `@revealui/db/schema/sites` - Site configuration tables
- `@revealui/db/types` - TypeScript types for database entities

## Database Management

```bash
# Generate types from schema
pnpm --filter @revealui/db generate:types

# Generate migration files
pnpm --filter @revealui/db db:generate

# Run migrations
pnpm --filter @revealui/db db:migrate

# Push schema changes (development only)
pnpm --filter @revealui/db db:push

# Open Drizzle Studio (database GUI)
pnpm --filter @revealui/db db:studio
```

## Type Safety

All database operations are fully type-safe:

```typescript
import { createClient } from '@revealui/db/client'
import { users } from '@revealui/db/schema/users'

const db = createClient({ connectionString: process.env.POSTGRES_URL! })

// TypeScript knows the shape of user rows
const allUsers = await db.select().from(users)
// allUsers: { id: string, email: string, name: string | null, ... }[]

// Insert is type-checked
await db.insert(users).values({
  email: 'test@example.com',
  name: 'Test User'
  // TypeScript error if you add invalid fields
})
```

## When to Use This

- You need type-safe database queries against the RevealUI schema (users, posts, agents, vectors)
- You're running migrations or generating types from the Drizzle schema
- You want a pre-configured client for NeonDB (Postgres)
- **Not** for validation logic  -  use `@revealui/contracts` for Zod schemas
- **Not** for direct SQL  -  use Drizzle's query builder or `db.execute()` for raw queries

## Design Principles

- **Unified**: One schema definition (123 tables) drives types, queries, and migrations across all apps
- **Orthogonal**: Schema files are cleanly separated by domain (cms, users, agents, vector, crdt) with no cross-domain entanglement
- **Sovereign**: Your database, your schema, your migrations  -  no hosted schema service in the loop

## Related Documentation

- [Migration Discipline](./docs/migrations-discipline.md) - How migrations work and rules to prevent silent failures
- [Database Guide](../../docs/DATABASE.md) - Complete database setup and configuration
- [Drizzle ORM Docs](https://orm.drizzle.team/) - Official Drizzle documentation

## License

MIT
