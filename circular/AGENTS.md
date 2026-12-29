Read `../.ralph/AGENTS.md` first. The rules below are specific to Circular.

Circular is a ticket system for agents. It has no user interface: agents use it through an MCP
server running in one Cloudflare Durable Object with SQLite.

## Packages

- `lib/core` (`circular.lib.core`): domain types and rules.
- `mcp` (`circular.mcp`): MCP, JSON, SQL and parsing of raw input through core. Its entry
  point is `circular.mcp.respond`, over the `Db` service.
- `mcp/wasm` (`circular.mcp.wasm`): the `sql_exec` import and the `handle` export. It is a
  separate package because its linker flags apply to WASM only and break the native test link.

## JavaScript

JavaScript is an approved exception to the Blood-only rule for the adapter in `src/`: WASM
loading, string passing, HTTP in and out, the SQL call, and verifying Cloudflare Access login.
JavaScript integration tests in `scripts/` may exercise that adapter. JavaScript holds no business
logic.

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
| Access tests | `npm run test:auth` |
| Restart check | `npm run test:restart` |

Cloudflare Access requires `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, and `OWNER_EMAIL` configured for deployed requests. The owner email is matched case-insensitively against the Access assertion email. The restart check sets `LOCAL_ACCESS_BYPASS=1` for loopback requests only; do not configure this variable in Wrangler deployment settings.

## Releases

- Publish a new SemVer release after each completed ticket: `0.Y.0` for new MCP tools or capabilities, `0.Y.Z` for fixes and internal changes, `1.0.0` once the v1 scope is complete.
- Keep `"version"` in `package.json` and the MCP server version in `mcp/mcp.blood` in sync.
- Record every release in `CHANGELOG.md` with ticket IDs and user-facing and schema notes.
- Create the annotated git tag `circular-v<semver>` and deploy to Cloudflare Workers only with explicit human approval.
- Once a table is deployed to production, adding a column needs a SQLite migration (`ALTER TABLE`); `CREATE TABLE IF NOT EXISTS` alone does not change an existing table.

## Post-deploy smoke test

After each approved deploy, dispatch a lightweight `live-check` worker (`claude` `haiku`, or a lightweight `agy` model such as `gemini-4-helium` when available). It runs this from `circular/` at the deployed commit, reports the output and fixes nothing:

```sh
npm run test:smoke:live
```

It goes through the `mcptools` gateway upstream `circular`. Check the login first with `mcptools gateway status`; the person runs `mcptools gateway login circular` if it has expired. It checks:

- `POST /mcp` without authentication returns 401.
- `tools/list` has the expected tool names and parameters.
- Warm-up, sequential and concurrent `list_teams` calls all succeed, with latency in ms. Tune with `--concurrency` and `--rounds`.
- A temporary `Smoke-<timestamp>-<rand>` ticket type can be created, renamed, listed and deleted, and invalid input writes nothing. No teams, projects or tickets are created, because they cannot be deleted.

The gateway does not expose the server version, so this run reports `VERSION NOT VERIFIED`. To verify it, add `--url https://circular.cloudbridge.uy/mcp --header "<Name>: <value>"` with a valid Access credential; never write the credential into the repository or a report.

Cleanup runs in a `finally` block after any failed check, Ctrl-C or `SIGTERM`, and the run fails if a `Smoke-` type remains; delete it by the name printed. A killed process (`SIGKILL`) cannot clean up.

For a local server, use `--url http://127.0.0.1:8787/mcp --local-bypass` with `LOCAL_ACCESS_BYPASS=1`. Add `--json` for JSON output.
