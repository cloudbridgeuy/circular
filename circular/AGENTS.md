Read `../.ralph/AGENTS.md` first. The rules below are specific to Circular.

Circular is a ticket system for agents, with an MCP server running in one Cloudflare Durable Object
with SQLite and a static site.

## Packages

- `lib/core` (`circular.lib.core`): domain types and rules.
- `mcp` (`circular.mcp`): MCP, JSON, SQL and parsing of raw input through core. Its entry
  point is `circular.mcp.respond`, over the `Db` service.
- `mcp/wasm` (`circular.mcp.wasm`): the `sql_exec` import and the `handle` export. It is a
  separate package because its linker flags apply to WASM only and break the native test link.

## JavaScript

JavaScript is an approved exception to the Blood-only rule for the adapter in `src/`: WASM
loading, string passing, HTTP in and out, the SQL call, verifying Cloudflare Access login, and
serving static site assets. The `ASSETS` binding serves `circular/site/` for unauthenticated GET
and HEAD requests outside `/mcp` and `/mcp/*`. Requests to `/mcp` and its descendants, write
requests, and requests without the binding require a Cloudflare Access JWT for either `OWNER_EMAIL` or a
service token (see Caller identity).
JavaScript integration tests in `scripts/` may exercise that adapter. JavaScript holds no business
logic.

- Discard the WASM instance after a trap.
- `transactionSync` rolls back on a trap, not on a typed error. Make every decision before
  writing, so a refused request leaves nothing saved.
- Too-large data gets a clear error, not a trap.

## Caller identity

- `src/adapter.js` admits a verified Access JWT that carries exactly one of an `email` claim equal to `OWNER_EMAIL` (trimmed, ignoring case) or a `common_name` claim, the Client ID of a service token. A JWT with both or neither gets 403.
- `src/adapter.js` always removes a client-sent `X-Circular-Caller`. After the Access check it sets that header to `encodeURIComponent(JSON.stringify(identity))`, where `identity` is `{type:"user",name:ownerEmail}` for the owner or `{type:"token",client_id:clientId,owner:ownerEmail}` for a service token. `ownerEmail` is `OWNER_EMAIL` trimmed and lowercased; `clientId` is the claim unchanged. Under `LOCAL_ACCESS_BYPASS` there is no verified identity, even if a JWT is sent, so the header is not set.
- `src/worker.js` decodes the header to a JSON string, empty when absent, and passes it into WASM on every `handle` call, including both calls of the attachment flow. It takes no identity from the body.
- `circular.mcp.respond(request, caller)` treats empty caller bytes as no verified identity. It parses non-empty bytes once through core; if they are malformed it replies with a JSON-RPC error and writes nothing.
- For a `token` caller, Blood looks up on every request the active persona holding that Client ID (case-sensitive) and granted by `owner`. The caller then has type `agent` or `system`, the persona name and its permission. With no such persona, or when storage fails during the lookup, the reply is the JSON-RPC error "this service token has no access".
- `tool_effect` in `mcp/mcp.blood` is the one list of read tools. It sets `readOnlyHint` in `tools/list` and limits a read-only persona to those tools. The persona tools need a `user` caller.

## Attachments

File bytes live in R2 (binding `ATTACHMENTS`, bucket `circular-attachments`). Metadata lives in SQLite (`attachments`, `attachment_seq`). Blood is synchronous and never sees file bytes, so `src/worker.js` has one narrow byte-shuttling exception. It applies only to `attach_file`, `get_attachment` and `delete_attachment`, behind the same `/mcp` Cloudflare Access check and persona permissions as MCP requests.

- The HTTP body limit stays 64 KiB, except for a `tools/call` of `attach_file`, which may be up to 8 MiB.
- Blood decides everything else: ticket, filename, content type, the 5 MiB (5242880 byte) limit, the `ATT-<seq>` ID and the R2 key `tickets/<ticket>/<id>`. A refusal writes nothing to R2 or SQLite.

### Contract between `worker.js` and Blood

Clients call `attach_file` with `{ticket, filename, content_base64, content_type?}`, as the tool schema says. Blood receives `{ticket, filename, content_type?, size, sha256}`:

- `worker.js` refuses invalid standard base64, removes `content_base64`, and sets `size` (decoded bytes) and `sha256` (64 lowercase hex characters) itself, overwriting anything the client sent.
- Blood replies to `attach_file`, `get_attachment` and `delete_attachment` with `{id, ticket, filename, content_type, size, sha256, key}`. `list_attachments` replies with `{attachments: [...], after?}` of the same records, 50 per page, and reads no R2 object.
- After Blood accepts `attach_file`, `worker.js` puts the bytes at `key`. If the put fails, it removes the metadata through `delete_attachment` and returns an error.
- On `get_attachment`, `worker.js` reads `key` and adds `content_base64` to `structuredContent`. A missing object is an error.
- On `delete_attachment`, Blood deletes the metadata and `worker.js` then deletes `key`.

`npm run test:attachments` builds the WASM and runs these flows through `worker.js` with in-memory R2 and SQLite.

## Local commands

Run these from `circular/`, with `blood` on `PATH`. Local only: never log in or deploy.

| Task | Command |
|---|---|
| Install | `npm ci` |
| Build the WASM | `npm run build` |
| Serve on localhost | `npm run dev` |
| Access tests | `npm run test:auth` |
| Attachment tests | `npm run test:attachments` |
| Caller identity test | `npm run test:caller` |
| Restart check | `npm run test:restart` |

Cloudflare Access requires `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, and `OWNER_EMAIL` configured for deployed MCP requests. The owner email is matched case-insensitively against the Access assertion email. The restart check sets `LOCAL_ACCESS_BYPASS=1` for loopback requests only; do not configure this variable in Wrangler deployment settings.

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
