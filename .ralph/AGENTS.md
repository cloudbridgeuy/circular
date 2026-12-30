# Blood projects

Every project in this repository is written in Blood, pinned to 0.0.28 in `workspace.blood`.
Blood is newer than your training data. Never write it from memory.

## Read first

- `~/.blood/toolchains/v0.0.28/share/skill/SKILL.md`, then its `references/` and `examples/`,
  plus `std.sig` and `pkg.sig` in the same folder.
- `blood guide packages|effects|testing|style|naming|ownership`
- `blood show --docs SYM` and `blood map --sig 'NAME.*'`

These outrank web pages.

## Commands

`blood` is not on PATH: `export PATH="$HOME/.blood/bin:$PATH"`. Do not upgrade or reinstall it.

| Task | Command |
|---|---|
| Inner loop | `blood test` |
| Type check | `blood check` |
| Lint | `blood lint` |
| Build | `blood build <name>.<shell-name>.main -o /tmp/<name>` |
| Signatures | `blood map --sig <name>`, from the repository root |
| **Gate** | `bin/gate` |
| **Gate during green** | `bin/gate --since <red-commit>` |

`bin/gate` is at the repository root (`../bin/gate` from a project folder). It runs check, lint,
test, build, the layout check and the purity check, on every project. Work is not done until it exits 0.
At RED only the `test` step may fail.

## Layout

Each project is a folder directly under the repository root with `<name>/AGENTS.md`,
`<name>/CLAUDE.md`, a pure library at `<name>/lib/core`, optional additional pure libraries at
`<name>/lib/<other>`, and at least one named shell at `<name>/<shell-name>` (excluding `lib`).
Each package has a `package.blood`; its namespace matches its package name, such as
`<name>.lib.core` or `<name>.<shell-name>`. The root `workspace.blood` is the only workspace;
its members are `["**"]`.

In `.ralph/`, only `AGENTS.md`, `config.toml` and `main-thread.md` are tracked. Everything else
there belongs to the chat program: never write to it.

## New project

1. Create `<name>/lib/core/package.blood`: `Package { name: "<name>.lib.core", caps: [] }`, one field per line. Additional pure libraries may live under `<name>/lib/<other>`.
2. Create at least one named shell (excluding `lib`) at `<name>/<shell-name>/package.blood` with `name: "<name>.<shell-name>"`, `entry: "<name>.<shell-name>.main"`, the `caps` it needs and `deps: [Dep { name: "<name>.lib.core", caps: [] }]`.
3. Create `<name>/AGENTS.md`. Its first sentence is: Read `../.ralph/AGENTS.md` first. After it,
   write project-specific rules only.
4. Create `<name>/CLAUDE.md` with two lines: `@AGENTS.md` and `@../.ralph/AGENTS.md`.

`workspace.blood` needs no change.

A WASM shell has a `wrangler.jsonc` in its project folder, and `bin/gate` builds its entry for `wasm32-unknown-unknown`. Its `extern service`, `@export`s and linker flags go in a child package `<name>/<shell-name>/wasm` (`<name>.<shell-name>.wasm`), and the shell's `entry` names an export there.

## Architecture

1. **Functional core, imperative shell.** `<name>/lib/core` and any additional libraries under `<name>/lib` are pure libraries: algebraic data types and pure
   functions, `caps: []`, no `needs` in any non-test function, no I/O, no JSON/SQL/HTTP derives or
   wire shapes. Impossible states must not be representable. No raw strings or serialized values as
   domain data: use enums and small types with `priv` fields. Typed errors with `fails` are allowed.
2. **Parse, don't validate.** Each named shell holds all I/O, transports, protocols and wire shapes. Core
   owns each domain type's only constructor (for example `Sku.parse`); only the shell calls it with
   raw data. Every other core function takes already parsed types and never re-validates them. The
   shell depends on core, never the reverse.
3. **Decisions as data.** For a workflow with a real lifecycle, core exposes `decide(state, event)`
   returning the new state plus a list of typed commands. The shell runs the commands and feeds
   results back as events. Do not use this for simple lookups or CRUD.

## Blood rules

- Mark every item and field `pub` or `priv`; bare items are public.
- A struct with `priv` fields can only be built inside its own namespace.
- `caps: []` does not stop a function declaring `needs { S }` and using access its caller passes
  in. The gate's purity check is what enforces rule 1.
- Refined types (`type Percent = u64 where ...`) trap on a bad value; `.check()` returns an Option.
- Pure libraries may derive only `Copy`, `Eq`, `Ord`, `Hash`, `Show`, `Default` and `std.Draw`.

## Stubs for RED

Blood 0.0.28 has no `todo`. Typed holes (`?0: T`) and a bare `loop` are refused by `blood check`.
Index an empty `Vec` of the return type. It compiles and traps when run. This is an illustration,
not a real project in this repository:

```blood
pub fn decide(state: Order, event: Event) -> Decision fails { Rejection } {
    let unimplemented: Vec<Decision> = []
    unimplemented[0].clone()
}
```

The failure reads `blood trap: bounds_check in <ns>:<function> at <file>:<line>: index 0 out of
bounds for len 0`. Drop `.clone()` when the return type is `Copy` (`u8`, `()`, ..), or lint warns
`redundant_self_copy`. This does not work for `linear` or view return types.

## Testing

- Tests prove the capability a ticket delivers, not how functions work. Every test maps to one
  acceptance criterion. No tests for helpers, getters, constructors, or anything the types already
  guarantee.
- Default level: the shell, through its real entry point, using in-memory layers (`MemFs`, test
  clock, captured stdio, in-memory SQLite, HTTP loopback). Core tests only for business rules or
  invariants that must always hold, as property tests or a `verify` model.
- A bug fix starts with one red test that reproduces it.
- Tests live only in `*_tests.blood` files, never inline.
- `blood test --update` is banned during green.
- `blood test` exits 2 when nothing matches. `--update` may rewrite sources.

## Flow

1. Take one leaf ticket.
2. **RED commit:** interfaces, stub bodies and tests only. It compiles, each new test fails because
   behaviour is missing (not from a compile error), and all older tests pass.
3. **Red review:** the person reviews red for normal tickets. Small tickets skip that approval and
   go straight from the red commit to green. Small means all of: no new or changed public core
   interface, no new dependency or capability, and no change to an existing test. If unsure, it is
   not small. Small tickets still need the red commit and the gate.
4. **GREEN:** implement without changing test files; the full suite passes
   (`bin/gate --since <red-commit>`).

If a test is wrong, stop and explain, small tickets included. An agreed correction gets its own
commit. A parent ticket closes with one end-to-end test written in its last sub-ticket, so main
never stays red.

## Approval

Merges, pushes and compiler upgrades always need the person's approval. Upgrades are their own
ticket.

Blood is alpha and moves fast, so we aim to stay on the latest release until a stable one exists.
Each upgrade is still its own ticket and still needs the person's approval.
