import type { Skill } from '../../schemas/skill.js';

export const dbMigrateSkill: Skill = {
  id: 'db-migrate',
  tier: 'pro',
  name: 'Database Migration',
  description: 'Create and review Drizzle ORM migrations for NeonDB, including pgvector schemas',
  disableModelInvocation: true,
  skipFrontmatter: false,
  filePatterns: [],
  bashPatterns: [],
  references: {},
  content: `# Database Migration Workflow

Guide for creating and applying Drizzle ORM migrations in RevealUI's NeonDB database.

## Pre-Flight Checks

Before creating a migration:

1. **Identify the schema owner and target environment**:
   - Application tables, sessions, RAG embeddings and AI memory use NeonDB through \`@revealui/db\` and Drizzle.
   - Vector schemas use PostgreSQL \`pgvector\`; inspect \`packages/db/src/schema/vector.ts\` and \`packages/db/src/schema/rag.ts\`.
   - Confirm the development database target before applying any migration. Do not reintroduce a retired database client or a second auth store.

2. **Check existing schema** for conflicts:
   \`\`\`bash
   # View current schema files
   ls packages/db/src/schema/

   # Check for table name conflicts
   rg -n -F 'pgTable(' packages/db/src/schema/
   \`\`\`

3. **Verify contracts alignment**  -  new tables/columns should have corresponding Zod schemas:
   \`\`\`bash
   ls packages/contracts/src/
   \`\`\`

## Migration Steps

### Step 1: Modify Schema

Edit the appropriate schema file in \`packages/db/src/schema/\`:

- Follow existing patterns (see adjacent schema files)
- Use Drizzle's \`pgTable\`, column types, and relations
- Add indexes for frequently queried columns
- Add \`createdAt\`/\`updatedAt\` timestamps with defaults

### Step 2: Generate Migration

\`\`\`bash
pnpm --filter @revealui/db db:generate
\`\`\`

The maintained command builds the current schema before generation and stops if the build fails.

Review the generated SQL in \`packages/db/migrations/\`  -  check for:
- Destructive changes (DROP TABLE, DROP COLUMN)
- Data loss risks (column type changes without USING clause)
- Missing indexes on foreign keys

### Step 3: Apply Migration (Development Only)

\`\`\`bash
# Development database ONLY  -  never production
pnpm --filter @revealui/db db:migrate
\`\`\`

**NEVER run \`drizzle-kit push\`** — use the maintained migration command above and review the generated SQL first. Runtime hook availability does not replace this requirement.

### Step 4: Verify

\`\`\`bash
# Typecheck the db package
pnpm --filter @revealui/db typecheck

# Run db tests
pnpm --filter @revealui/db test

# If schema changes affect contracts, update and test those too
pnpm --filter @revealui/contracts typecheck
pnpm --filter @revealui/contracts test
\`\`\`

### Step 5: Update Contracts (if needed)

If you added new tables or columns that are exposed via the API:

1. Add/update Zod schema in \`packages/contracts/src/\`
2. Export from \`packages/contracts/src/index.ts\`
3. Update any API routes that use the new schema

## Schema Ownership

| If your change touches... | Put it in... | Client |
|---------------------------|-------------|--------|
| Content, users, sessions, products, orders | \`packages/db/src/schema/\` | Drizzle ORM on NeonDB |
| Vector embeddings, AI memory | \`packages/db/src/schema/vector.ts\`, \`packages/db/src/schema/rag.ts\` | Drizzle ORM with pgvector on NeonDB |
| Authentication behavior | \`packages/auth/\` and its database schema owner | Existing RevealUI session/auth integration |

Keep database access behind its owning package and preserve authentication and tenant boundaries.

## Rollback

If a migration needs to be reverted:

1. Create a new migration that undoes the changes (Drizzle doesn't have built-in rollback)
2. Never manually edit the migration journal (\`_journal.json\`)
3. Document the rollback reason in the migration file comment`,
};
