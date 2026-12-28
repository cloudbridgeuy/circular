Read `../.ralph/AGENTS.md` first. The rules below are specific to Circular.

Circular is a ticket system for agents. It has no user interface: agents use it through an MCP
server running in one Cloudflare Durable Object with SQLite.

## Packages

- `core` (`circular.core`): domain types and rules.
- `shell` (`circular.shell`): MCP, JSON, SQL and parsing of raw input through core. Its entry
  point is `circular.shell.respond`, over the `Db` service.
- `shell/wasm` (`circular.shell.wasm`): the `sql_exec` import and the `handle` export. It is a
  separate package because its linker flags apply to WASM only and break the native test link.

## JavaScript

JavaScript is an approved exception to the Blood-only rule, for the adapter in `src/` only: WASM
loading, string passing, HTTP in and out, and the SQL call. It holds no business logic.

- Discard the WASM instance after a trap.
- `transactionSync` rolls back on a trap, not on a typed error. Make every decision before
  writing, so a refused request leaves nothing saved.
- Too-large data gets a clear error, not a trap.

## Local commands

Run these from `circular/`, with `blood` on `PATH`. Local only: never log in or deploy.

| Task | Command |
|---|---|
| Install | `npm ci` |
| Build the WASM | `npm run build` |
| Serve on localhost | `npm run dev` |
| Restart check | `npm run test:restart` |
