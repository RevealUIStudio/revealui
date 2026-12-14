---
visibility: public
---

# @revealui/mcp

MCP (Model Context Protocol) servers for RevealUI. Connect your AI agents to coding tools, payments, databases, app hosting, browser testing, and more via standardized tool interfaces.

> **License: Fair Source (FSL-1.1-MIT).** `@revealui/mcp` is one of the five Pro packages (`@revealui/ai`, `@revealui/engines`, `@revealui/harnesses`, `@revealui/mcp`, `@revealui/services`) — source-visible in the public repo, free to use commercially under the FSL non-compete, and converting to plain MIT two years after each release.

## Overview

`@revealui/mcp` ships **12 MCP servers** that `revealui-mcp` can launch (the `SERVERS` map in `packages/mcp/src/cli.ts`). A representative sample by tool category:

| Category | Launcher | Tools provided |
|--------|----------|---------------|
| Payments | `launchStripeMcp` | Customers, invoices, subscriptions, products, prices |
| Databases | `launchNeonMcp` | SQL queries, migrations, branching |
| App hosting | `launchVercelMcp` | Deployments, domains, env vars, logs |
| Browser testing | `launchPlaywrightMcp` | Browser automation, screenshots, testing |
| Web framework tooling | `launchNextDevtoolsMcp` | Runtime diagnostics |
| Docs, content, email, memory, contracts, knowledge graph | (see source, `packages/mcp/src/servers/`) | First-party platform servers. Some run as standalone stdio servers with a `setCredentials()` export the Hypervisor calls to inject tenant credentials before tool invocations, not via a `launch*` factory. |

## Installation

```bash
pnpm add @revealui/mcp
```

## Quick start

```typescript
import { launchStripeMcp } from '@revealui/mcp'

// Launchers return a server handle; see packages/mcp/src/index.ts and the
// per-server source files (e.g. packages/mcp/src/servers/stripe.ts) for the
// current API shape and configuration.
// Launchers take no arguments. They read configuration from the environment.
// launchStripeMcp reads STRIPE_SECRET_KEY.
await launchStripeMcp()
```

## Using with an agent

The MCP-to-agent integration ships in `@revealui/ai` (Fair Source / Pro). See [`packages/ai/src/tools/mcp-adapter.ts`](https://github.com/RevealUIStudio/revealui/blob/main/packages/ai/src/tools/mcp-adapter.ts) for the current adapter API. The hypervisor + metering primitives that connect MCP tool calls to your billing surface live in `@revealui/mcp` itself; see [`packages/mcp/src/hypervisor.ts`](https://github.com/RevealUIStudio/revealui/blob/main/packages/mcp/src/hypervisor.ts) and [`packages/mcp/src/metering.ts`](https://github.com/RevealUIStudio/revealui/blob/main/packages/mcp/src/metering.ts).

## Per-server snippets

Each launcher takes no arguments and reads configuration from the environment. The canonical reference is the source file under [`packages/mcp/src/servers/`](https://github.com/RevealUIStudio/revealui/tree/main/packages/mcp/src/servers); examples:

- `launchStripeMcp()` reads `STRIPE_SECRET_KEY`
- `launchNeonMcp()` reads `NEON_API_KEY`
- `launchPlaywrightMcp()` takes no arguments
- `launchVercelMcp()` reads `VERCEL_API_KEY` or `VERCEL_TOKEN`

For tool names + parameter schemas exposed by each server, point your MCP client at the launcher and call `tools/list` per the [MCP spec](https://modelcontextprotocol.io).

## Related

- [Pro overview](/docs/PRO)
- [AI agents](/docs/AI)
- [`packages/mcp` source](https://github.com/RevealUIStudio/revealui/tree/main/packages/mcp)
