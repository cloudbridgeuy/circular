# Changelog

All notable changes to Circular are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] - 2026-12-29

### Added

- Tickets CRUD and filtering (`GUZ-2318`, `GUZ-2319`, `GUZ-2320`): `create_ticket`, `get_ticket`, `update_ticket` and `list_tickets`, with monotonic per-team numbering (`<TEAM>-<seq>`), 5 workflow statuses (`Backlog`, `Todo`, `In Progress`, `Done`, `Canceled`), and keyset-paged filtering by `team` and `status`.
- Projects (`GUZ-2326`): `create_project`, `get_project`, `update_project` and `list_projects`, assigning, moving and clearing a ticket's `project`, and filtering `list_tickets` by `project`.
- Storage: new `team_sequences`, `tickets` and `projects` SQLite tables.

## [0.1.0] - 2026-12-28

### Added

- Teams (`GUZ-2317`, `GUZ-2341`): `create_team` and keyset-paged `list_teams` (50 per page, 100-character team name cap).
- Cloudflare Workers and Durable Object SQLite deployment, and Cloudflare Access Managed OAuth with fail-closed `OWNER_EMAIL` enforcement (`GUZ-2323`, `GUZ-2324`).
