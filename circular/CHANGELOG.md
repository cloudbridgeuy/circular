# Changelog

All notable changes to Circular are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.9.1] - 2027-01-02

### Fixed

- Use far fewer database rows for word search and comment listing (`CBUY-13`). Word search (`list_tickets` with `query`) and `list_comments` looked at every comment, which could use up Cloudflare's free daily limit of 5,000,000 rows read. On a local server with made-up data (250 tickets, 750 comments), a one-word search went from 180,402 rows read to 1,498. Search still reads every ticket.

### Storage

- Adds the SQLite index `comments_by_ticket` on `comments (ticket, seq)`, created on first use. No upgrade step is needed. No tool, reply or saved data changes.

## [1.9.0] - 2026-12-31

### Added

- Read the ledger in order (`CBUY-116`): one new tool, `read_ledger`, bringing the total from 37 to 38. It returns the whole ledger, oldest entry first, in pages, and takes an optional `after` position.
  - Each entry is returned as stored, with its own ledger format version and every kept text. Long text comes in parts: an entry marked `more` continues on the next page.
  - Only a signed-in user can call it. Every `agent` and `system` persona is refused, including `read-only` ones.
  - `tools/list` marks it read-only, which makes 16 tools marked so. A `read-only` persona can still use only 15 of them.

### Important

- **`read_ledger` returns everything ever written to the ledger, including text that was later edited or deleted. Keep its output as private as the database itself.**
- It only reads. This release has no tool that rebuilds a database from the ledger and copies nothing to R2.

### Storage

- No table or column changes and no upgrade step. If you are upgrading from before 1.8.0, read the 1.8.0 notes below first.

## [1.8.0] - 2026-12-30

### Added

- Keep a history of every change (`CBUY-18`, `CBUY-99`): each change to a team, project (with its documents), ticket type, persona or ticket (with its comments, documents, attachments and blockers) is written to one ordered, versioned ledger. Each entry has a ledger format version and a change number. The ledger holds what is needed to rebuild the data as it was at any recorded change. No tool does that rebuild in this release.
  - One new tool, `list_history`, bringing the total from 36 to 37. It takes exactly one of `ticket`, `team`, `project`, `ticket_type` or `persona`, and an optional `after`. It returns at most 7 entries per call, oldest first.
  - It is a read tool, so a `read-only` persona may use it, which makes 15 read tools. Persona history needs a signed-in user.
  - A change that cannot be recorded is fully undone.
  - The database refuses to edit, delete or replace ledger entries.

### Important before you upgrade

- **Text that is edited out or deleted stays in the ledger for good. Do not put secrets in tickets, comments or documents.** Remove any secret already there before upgrading, because the upgrade copies existing data into the ledger.
  - `list_history` shows old and new values of names, ticket titles and other ticket fields, and persona settings. It shows document titles and attachment filenames, including those of deleted items.
  - Descriptions, comment text and document bodies are stored but not shown by `list_history`. A changed description is listed only as changed.
  - The content of attached files is not copied into the ledger.
- **Take a copy of your data before upgrading.** Going back to 1.7.1 after the upgrade leaves gaps in the ledger, because 1.7.1 does not write to it. Upgrading again does not fill them.
- Changes made before the upgrade cannot be recovered. The first tool call that succeeds after it writes `opened` entries for the existing data, with the time of the upgrade and no author.
- This release does not include backup to R2 or restore.

### Storage

- New SQLite tables `ledger`, `ledger_text` and `ledger_opening`, with indexes and triggers, created on that first call. No existing table gains or loses a column.

## [1.7.1] - 2026-12-30

### Changed

- Upgrade Blood from 0.0.25 to 0.0.28 (`CBUY-39`): Blood 0.0.28 is now needed to build Circular. There are still 36 tools, with no new tool options.
- Blood’s `mcp` package changes four rare protocol replies, which MCP clients could notice:
  - `server/discover` now lists only protocol version `2026-07-28`.
  - The `Unsupported protocol version` error now lists only protocol version `2026-07-28`.
  - `tools/list` with an invalid cursor is now refused with `-32602` instead of ignoring the cursor.
  - A request id over 1,024 bytes is now refused with `-32600`.
- `initialize` still accepts the older protocol versions exactly as before.
- Storage: no schema change and no migration. Data written by the 0.0.25 build was read back identically by the 0.0.28 build on the local Cloudflare server.

## [1.7.0] - 2026-12-30

### Added

- Let agent and system personas in (`CBUY-37`): an AI agent or a script can now use `/mcp` with a Cloudflare service token registered as a persona. The tool count stays 36.
  - To set one up, create a service token in Cloudflare Zero Trust, add a Service Auth policy for it to the Access application, register its Client ID with `register_persona`, and send the `CF-Access-Client-Id` and `CF-Access-Client-Secret` headers with each request. The secret is never given to Circular.
  - A request is admitted with the owner’s email login or a service token, never both. The Client ID is matched exactly, including case, to an active persona granted by the current owner, on every request, so a revoke takes effect on the next one. Unregistered, revoked and former-owner tokens get `this service token has no access`, as does any token when the lookup fails in storage.
  - A `read-only` persona may use only the 14 read tools, which `tools/list` now marks as read-only. A `read-write` persona may use every tool except the three persona tools, which only a signed-in user may use.
  - Comments by a persona carry `"author": {"type": "agent" or "system", "name": "<persona name>"}`, and keep the name after a revoke. A persona may edit or delete only its own comments. The owner’s rights over comments are unchanged.
- Storage: no schema change. The comment author columns can now hold `agent` or `system`, and the `personas` table and its index, added in 1.6.0, are now also created on the first service-token request.

## [1.6.0] - 2026-12-30

### Added

- Manage agent and system personas (`CBUY-36`): three new tools, bringing the total from 33 to 36. A persona records which Cloudflare service token, identified by its Client ID, is meant to act as which AI agent or script, and what it may do. **Personas cannot log in yet: service tokens are still refused. Login comes in a later release (`CBUY-37`).**
  - `register_persona` takes `name`, `type` (`agent` or `system`), `permission` (`read-only` or `read-write`) and `client_id`, all required. Surrounding spaces are trimmed from the name, which has at most 100 characters, is unique ignoring ASCII case and is never reusable. A Client ID has at most 128 printable ASCII characters without spaces and belongs to at most one active persona. Give only the Client ID, never the token secret.
  - `list_personas` takes an optional `after`. It lists every persona, revoked ones included, ordered by name ignoring ASCII case, 50 per page.
  - `revoke_persona` takes `name`, ignoring ASCII case. Revoking is final. The persona stays listed with `revoked_at`, and its Client ID can be registered again under a new name.
  - Only a signed-in user can use these tools. `granted_by` is the verified login email, and no tool option can set it. Under the local login bypass there is no login, so all three refuse.
- Storage: a new `personas` SQLite table and the partial unique index `personas_active_client_id`, created on the first use of a persona tool. No existing table changes.

## [1.5.0] - 2026-12-30

### Added

- Show who wrote each comment (`CBUY-16`): the replies of `add_comment`, `list_comments` and `edit_comment` carry `"author": {"type": "user", "name": "<login email>"}` for every new comment. The name is the verified login email, trimmed and in lower case. No tool option can set it. Editing a comment keeps its original author. Comments written before 1.5.0, and comments made under the local login bypass, have no `author` field. A malformed identity refuses the request with `the verified caller is malformed` and writes nothing. There are still 33 tools, with no new tool options.
- Storage: the `comments` SQLite table gains the `author_type` and `author_name` columns. The upgrade is automatic, and existing comments are kept.

## [1.4.0] - 2026-12-30

### Added

- List only open tickets (`CBUY-14`): `list_tickets` takes an optional boolean `open`. With `true` it returns every ticket that is not Done or Canceled, including blocked tickets and tickets with open sub-tickets. It differs from `ready`, which also hides tickets with an open direct blocker or open direct sub-ticket; with both `true`, the result is the same as `ready` alone. It combines with every filter, `query`, `sort` and `after` paging. With `status` Done or Canceled the result is empty. `false` or null is the same as leaving it out. A value that is not a boolean is refused with `list_tickets: team, status, project, ticket_type, priority, due_before, due_after, sort, parent, after and query must be strings, and ready and open must be true or false`. A bad `ready` value gets this same message, which now mentions `open`. The reply format is unchanged.
- Storage: no change to existing tables or stored data, and no migration.

## [1.3.0] - 2026-12-30

### Added

- List tickets that are ready to work on (`CBUY-10`): `list_tickets` takes an optional boolean `ready`. With `true` it returns only tickets that are not Done or Canceled and have no open direct blocker and no open direct sub-ticket. Done and Canceled blockers and sub-tickets hold nothing up. In Progress tickets count as ready; add `status` to narrow that. It agrees with the `ready` value `completion_graph` reports, so a sub-ticket of a blocked parent can still be ready. It combines with every filter, `query`, `sort` and `after` paging. `false` or null is the same as leaving it out. A value that is not a boolean is refused with `list_tickets: team, status, project, ticket_type, priority, due_before, due_after, sort, parent, after and query must be strings, and ready must be true or false`. The reply format is unchanged.
- Storage: no change to existing tables or stored data, and no migration.

## [1.2.0] - 2026-12-30

### Added

- Search tickets by text (`CBUY-9`): `list_tickets` takes an optional `query`. A ticket matches when every word appears in its title, description or comments, in any order; the words may be spread across those fields and across different comments. ASCII letters match in either case, accented letters only in the same case, part of a word matches, and `%` and `_` are ordinary characters. It combines with every filter, `sort` and `after` paging. A blank query is refused with `a search query must not be blank`, a longer one with `a search query has at most 200 characters`, and one with more words with `a search query has at most 8 words`. The reply format is unchanged and does not show where a match was found.
- Storage: no change to existing tables or stored data, and no migration.

## [1.1.0] - 2026-12-30

### Added

- Read and rename a team (`CBUY-5`): `get_team` returns the `key` and `name` of a team by its `key`, in upper or lower case. `update_team` changes the name of a team and returns it; `key` and `name` are both required. The key never changes, so existing tickets and numbering are unaffected. An unknown key is refused with `team <KEY> does not exist`, and names are trimmed, must not be blank and have at most 100 characters.
- Storage: no schema change and no migration.

## [1.0.0] - 2026-12-29

Circular v1 is complete.

### Added

- Attachments (`GUZ-2338`, closing epic `GUZ-2337`): `attach_file` attaches a file to a `ticket` with a `filename`, `content_base64` and optional `content_type`; `list_attachments` lists a ticket's attachments without their content, 50 per page; `get_attachment` returns an attachment and its content by `id`; `delete_attachment` removes both.
- Limits: a file may be at most 5 MiB (5242880 bytes) decoded. The HTTP body limit stays 64 KiB, except for an `attach_file` call, which may be up to 8 MiB.
- Storage: file bytes live in the R2 bucket `circular-attachments` (binding `ATTACHMENTS`), which a deployment needs. Metadata lives in the new `attachments` and `attachment_seq` SQLite tables.

## [0.10.0] - 2026-12-29

### Changed

- Refuse to finish a ticket with open work (`GUZ-2333`, closing epic `GUZ-2329`: Dependencies and the completion graph): `update_ticket` no longer marks a ticket `Done` while any ticket in its completion graph is still open, and the refusal lists the open tickets.
- `Done` tickets no longer silently gain open required work: reopening a `Done` or `Canceled` ticket, `add_blocker` with an open blocker, creating a sub-ticket and reparenting an open ticket are refused when they would add open work to a `Done` ticket, and the refusal lists those tickets. `Canceled` transitions and links to `Done` or `Canceled` tickets are still allowed.

## [0.9.0] - 2026-12-29

### Added

- Completion graph of a ticket (`GUZ-2332`): `completion_graph` returns every sub-ticket and blocker reachable from a `ticket`, each listed once in a deterministic topological order with prerequisites first. Open tickets with no open dependencies are marked `ready`. A `Canceled` ticket other than the requested one counts as satisfied, and its subtree is not traversed. Large graphs are paged with `after`, at most 50 tickets per call.

## [0.8.0] - 2026-12-29

### Added

- Blocked tickets (`GUZ-2331`): `add_blocker` records that a `ticket` is blocked by a `blocker` (idempotent), `remove_blocker` removes that link, and `list_blockers` returns both `blocked_by` and `blocks` for a `ticket`, each ordered by team and numeric sequence. Links can cross teams. A ticket blocking itself is refused, and so is any cycle made of blockers alone or of blockers and sub-tickets together, from both `add_blocker` and `update_ticket` with `parent`; the cycle refusal names the full cycle path.
- Storage: new `ticket_blockers` SQLite table.

## [0.7.0] - 2026-12-29

### Added

- Sub-tickets (`GUZ-2330`): `create_ticket` takes an optional `parent` ticket number, `update_ticket` sets or changes it (`""` detaches the ticket from its parent), `get_ticket` and `list_tickets` return it, and `list_tickets` filters by `parent`, returning direct sub-tickets only. Hierarchies can be any number of levels deep and can cross teams. A parent that does not exist, a ticket as its own parent and a parent that would create an ancestor cycle are refused.
- Storage: idempotent `ALTER TABLE tickets ADD COLUMN parent TEXT NOT NULL DEFAULT ''` SQLite migration for existing databases.

## [0.6.0] - 2026-12-29

### Added

- Comments on tickets (`GUZ-2336`): `add_comment` adds a Markdown comment of 1 to 4000 characters to a `ticket`, `edit_comment` replaces the body of a comment and `delete_comment` removes it. `list_comments` lists the comments of a `ticket` oldest first, keyset-paged with `after`, at most 10 per call. Comments carry UTC `created_at` and, once edited, `updated_at` timestamps. A page with very large multi-byte or escaped bodies may return fewer than 10 comments with `after` set, to stay under the WASM reply buffer. This closes epic `GUZ-2334` (documents and comments).
- Storage: new `comments` and `comment_seq` SQLite tables.

## [0.5.0] - 2026-12-29

### Added

- Markdown documents attached to projects or tickets (`GUZ-2335`): `create_document` takes a title and exactly one owner, a `project` or a `ticket`. `get_document` reads the body in chunks of up to 10,000 characters per call using `offset`, `limit` and `next_offset`. `update_document` edits the title, replaces the body, or adds to its end with `append: true`, so long documents can be sent in parts. `list_documents` returns metadata only, keyset-paged, by `project` or `ticket`. `delete_document` removes a document.
- Storage: new `documents` and `document_seq` SQLite tables.

## [0.4.0] - 2026-12-29

### Added

- Ticket priority, due date and score (`GUZ-2328`): optional `priority` (`Urgent`, `High`, `Medium`, `Low`), `due_date` (a calendar-validated `YYYY-MM-DD` date) and `score` (`1..=100`) on `create_ticket` and `update_ticket`. On update, `""` clears the priority or due date and `0` clears the score.
- Ticket filtering and sorting (`GUZ-2328`): `list_tickets` filters by `priority`, `due_before` and `due_after` (both inclusive), and `sort` orders by `number` (default), `priority` or `due_date`, with tickets lacking the value last. This closes epic `GUZ-2325`.
- Storage: idempotent `ALTER TABLE tickets ADD COLUMN` SQLite migrations for `priority`, `due_date` and `score` on existing databases.
- Post-deploy smoke test: `npm run test:smoke:live`.

## [0.3.0] - 2026-12-29

### Added

- Configurable ticket types (`GUZ-2327`): `list_ticket_types`, `create_ticket_type`, `rename_ticket_type` and `delete_ticket_type`, seeded once with defaults (`Epic`, `Ticket`, `Task`, `Subtask`, `Bug`), refusing deletion of in-use types with their ticket count.
- Ticket type assignment and filtering (`GUZ-2327`): optional `ticket_type` on `create_ticket`, `update_ticket` (`""` clears), and `list_tickets` (case-insensitive filtering).
- Storage: adds `ticket_types` and `ticket_type_meta` tables and an idempotent `ALTER TABLE tickets ADD COLUMN ticket_type` migration for existing `0.2.0` databases.

## [0.2.0] - 2026-12-29

### Added

- Tickets CRUD and filtering (`GUZ-2318`, `GUZ-2319`, `GUZ-2320`): `create_ticket`, `get_ticket`, `update_ticket` and `list_tickets`, with monotonic per-team numbering (`<TEAM>-<seq>`), 5 workflow statuses (`Backlog`, `Todo`, `In Progress`, `Done`, `Canceled`), and keyset-paged filtering by `team` and `status`.
- Projects (`GUZ-2326`): `create_project`, `get_project`, `update_project` and `list_projects`, assigning, moving and clearing a ticket's `project`, and filtering `list_tickets` by `project`.
- Storage: new `team_sequences`, `tickets` and `projects` SQLite tables.

## [0.1.0] - 2026-12-28

### Added

- Teams (`GUZ-2317`, `GUZ-2341`): `create_team` and keyset-paged `list_teams` (50 per page, 100-character team name cap).
- Cloudflare Workers and Durable Object SQLite deployment, and Cloudflare Access Managed OAuth with fail-closed `OWNER_EMAIL` enforcement (`GUZ-2323`, `GUZ-2324`).
