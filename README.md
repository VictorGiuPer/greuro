# Greuro

A personal budgeting app: accounts, transactions, savings goals, trips, scheduled payments and net-worth forecasts. No ads or paywalls. It includes an **MCP server**, so an AI assistant such as Claude can read and manage the budget through the same rules as the app.

![Greuro](greuro.png)

## What's in it

- **Web app:** React PWA (Vite, Tailwind) that installs on a phone, deployed to GitHub Pages via GitHub Actions.
- **Backend:** Supabase: Postgres with row-level security, migrations and database tests.
- **MCP server:** a Supabase Edge Function (`supabase/functions/mcp`) with about 40 tools for reading financial data and making changes. See the [MCP README](supabase/functions/mcp/README.md).

## Design choices worth asking about

- **One domain layer for the app and the agent.** The browser and the MCP server share the same funding and calculation logic, so an AI agent can't do anything the app wouldn't allow.
- **Safe writes by AI agents.** Every change carries the data revision it was based on. Stale changes are rejected atomically in the database. `preview_budget_action` shows the exact effect of an action before it is saved, and batches are all-or-nothing.
- **No service-role key.** The MCP server acts as the signed-in user, under row-level security.
- **Money as integer cents** in all funding operations.

## Run locally

```bash
npm install
npm run dev     # http://localhost:5173/greuro/
npm test        # Vitest suite
```

Needs a `.env.local` with `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY`.

Built with Claude Code and Codex.
