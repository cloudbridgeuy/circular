# Circular

Circular is a self-hosted Model Context Protocol (MCP) server for tracking tickets with agents.
You manage work through an MCP client. There is no web app for managing tickets.

The [project site](https://circular.cloudbridge.uy/) and [manual](https://circular.cloudbridge.uy/docs/)
are public. The author’s instance is private. Run your own instance locally or on Cloudflare.

## What an agent can do

- Organize tickets by team, project and ticket type. Filter and sort work by priority or due date,
  and search tickets by the text of their title, description and comments.
  List only the tickets that are ready to work on.
  List only open tickets, including blocked ones and ones with open sub-tickets.
- Break a ticket into sub-tickets and record blockers, even across teams.
- Read the completion graph to find work that is ready. It lists each prerequisite once,
  before the work that depends on it. Circular refuses to mark a ticket Done while required work is open.
- Keep Markdown documents on projects or tickets, comment on tickets and attach files.
  Each new comment shows who wrote it: the verified login, such as `you@example.com`, or the persona.
  Comments made under the local login bypass have no author.
- Let AI agents and scripts in as personas, each with its own Cloudflare service token and a
  `read-only` or `read-write` permission. A persona may change only its own comments. Only a
  signed-in user can register, list and revoke personas. Circular is given the token’s Client ID,
  never its secret. The [manual](https://circular.cloudbridge.uy/docs/#personas) shows how to
  set one up.
- See who changed what and when with `list_history`, for one ticket, team, project, ticket type
  or persona (persona history needs a signed-in user). Text that is edited out or deleted stays
  in the history for good, so do not put secrets in tickets, comments or documents.
- Read the whole ledger in order with `read_ledger`. Only a signed-in user can call it. It
  returns everything ever written to the ledger, including edited and deleted text, so keep its
  output as private as the database.

## All 38 MCP tools

| Area | Tools |
| --- | --- |
| Teams | `create_team`, `list_teams`, `get_team`, `update_team` |
| Tickets and sub-tickets | `create_ticket`, `get_ticket`, `update_ticket`, `list_tickets` |
| Projects | `create_project`, `get_project`, `update_project`, `list_projects` |
| Ticket types | `create_ticket_type`, `list_ticket_types`, `rename_ticket_type`, `delete_ticket_type` |
| Documents | `create_document`, `get_document`, `update_document`, `list_documents`, `delete_document` |
| Comments | `add_comment`, `edit_comment`, `delete_comment`, `list_comments` |
| Blockers and completion | `add_blocker`, `remove_blocker`, `list_blockers`, `completion_graph` |
| Attachments | `attach_file`, `list_attachments`, `get_attachment`, `delete_attachment` |
| Personas | `register_persona`, `list_personas`, `revoke_persona` |
| History | `list_history`, `read_ledger` |

## Deploy to Cloudflare

For both deployment and local builds, install Git, Node.js, Blood 0.0.28 and lld
with `wasm-ld` for `wasm32-unknown-unknown`. Put `blood` on your PATH.

You need an active Cloudflare zone, Workers, a SQLite Durable Object, R2 and
Zero Trust Access. The [installation guide](https://circular.cloudbridge.uy/docs/#install)
covers the Cloudflare settings in detail.

```sh
git clone https://github.com/cloudbridgeuy/circular
cd circular/circular
npm ci
npx wrangler login
npx wrangler r2 bucket create circular-attachments
```

1. In [wrangler.jsonc](circular/wrangler.jsonc), replace only `routes` with your custom domain
   route. Use your domain in place of `circular.example.com` throughout.
2. Create a self-hosted Cloudflare Access application for `circular.example.com/mcp`.
   Allow only your owner email and enable Managed OAuth. This leaves the site and manual public.
3. Replace the placeholders below with your Access team domain, application AUD tag and
   the same owner email. Keep the values out of Git.

```sh
npm run build
npx wrangler deploy \
  --var 'ACCESS_TEAM_DOMAIN:<team-domain>' \
  --var 'ACCESS_AUD:<application-aud>' \
  --var 'OWNER_EMAIL:<owner-email>'
```

## Connect an MCP client

Point your OAuth-capable MCP client at `https://circular.example.com/mcp` on your domain.
For example, if you use the [mcptools](https://github.com/cloudbridgeuy/mcptools)
[gateway](https://mcptools.cloudbridge.uy/docs/gateway), add this to `~/.config/mcptools/config.toml`.

```toml
[[gateway.upstreams]]
prefix = "circular"
url = "https://circular.example.com/mcp"
auth = "oauth"
```

Run `mcptools gateway login circular`, sign in as the owner in your browser and restart
your MCP client. Ask the client to list teams with `circular_list_teams`. An empty list
confirms the connection on a fresh instance.

## Build and test locally

From the repository root, run the workspace checks, then build and test the Worker.
You do not need a Cloudflare login.

```sh
export PATH="$HOME/.blood/bin:$PATH"
./bin/gate
cd circular
npm ci
npm run build
npm run test:auth
npm run test:attachments
npm run test:restart
```

[bin/gate](bin/gate) checks, lints, tests and builds the Blood workspace and verifies
layout and purity. The [npm scripts](circular/package.json) test Access, file storage and
persistence across restarts.

Use `npm run dev` to serve the Worker locally. To try MCP without Access, start it with
`npx wrangler dev --var LOCAL_ACCESS_BYPASS:1` instead and connect to
`http://127.0.0.1:8787/mcp`. The bypass works only on loopback. Never deploy it.

## Repository layout

Circular is written in Blood and compiled to WebAssembly. [workspace.blood](workspace.blood)
pins the toolchain. The application lives in `circular/`.

- `lib/core/` holds pure domain types and rules. It performs no I/O.
- `mcp/` handles MCP, JSON and SQL. `mcp/wasm/` exposes the Blood shell as WebAssembly.
- [src/worker.js](circular/src/worker.js) handles HTTP, Access and WASM calls on Cloudflare Workers.
  One SQLite Durable Object stores records and attachment metadata. R2 stores file bytes.
- `site/` contains the static site and manual. `scripts/` contains integration checks.

## Limits

- Each deployment admits one owner email, and the service tokens that owner registers as personas.
  Teams organize work within that account.
- HTTP request bodies are limited to 64 KiB, except `attach_file` requests, which can
  reach 8 MiB. Each decoded file is limited to 5 MiB.
- Blood is pre-alpha. Use the pinned version to build Circular.

See the [changelog](circular/CHANGELOG.md) for release history.
