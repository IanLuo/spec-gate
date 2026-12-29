# AGENTS.md

## Commands

- Runtime: Bun 1.5.0 (`/tmp/bun-1.5/bun-darwin-aarch64/bun` in the dispatch environment; do not switch runtime).
- Install: `bun install --frozen-lockfile` (lockfile committed).
- Test: `bun test` (temp git-repo fixtures under `tests/`; no network, no writes outside temp dirs).
- Typecheck: `bun run typecheck` (`tsc --noEmit`).
- Build: `bun run build` (`bun build --compile --outfile spec-gate src/cli.ts`).
- Nix: `nix develop` (Bun 1.5.0 shell), `nix build` (package `spec-gate`).

Run `bun test` and `bun run typecheck` before saying done, and report the exact command and counts.

## Structure

- `src/cli.ts` — argument parsing, JSON/human output, exit codes 0/1/2.
- `src/pointers.ts` — base checks, pointer resolution, history walk and record matching.
- `src/matrix.ts` — manifest binding, UI binding, per-claim check reports.
- `src/manifest.ts` — `verifier.toml` parsing and validation.
- `src/claims.ts`, `src/records.ts` — claim blocks and recheck records.
- `src/markdown.ts`, `src/lockmarkers.ts` — CommonMark sections/hashes and lock/superseded resolution.
- `src/verify.ts` — merged worktree, tier-ordered runner, logs, run record (`verification-run/v1`).
- `src/publish.ts` — append-only evidence publishing to `verification-records` (plumbing, temp index, no force).
- `templates/spec-gate.yml` — GitHub Actions workflow template (PR verify+publish, base pointer drift).
- `src/notimpacted.ts` — `--not-impacted` file parsing and lookup.
- `src/rollup.ts` — verdict rollup/cleanliness rules (applied by `verify`).
- `src/version.ts` — tool version string.
- `tests/` — Bun tests and `helpers.ts` temp git fixture builder.

## Boundaries

- M0 + M1 + M2 + M3 only. `verify`, its run record, `publish` (append-only `verification-records` branch), and the CI workflow template are implemented; do not add receipts or signing, branch-protection automation, CI runs outside the template, or Orca automations.
- All grading inputs come from the base commit via `git show` / history, never the worktree or head tree. `matrix` records `--head` only; `verify` executes manifest commands in the merged result of base + head, built with git plumbing in a temp detached worktree.
- Fail closed: reason code plus `file:line` in the report; no skip, assume, or override flags. `run.json` is append-only (refuse to overwrite).
- Exit codes: 0 clean/ok, 1 not clean/built with defects, 2 could not run (bad args/repo/ref, manifest parse/structural error, merge conflict, existing `run.json`, invalid `--not-impacted` file, write failure).
- Report schemas are versioned (`spec-gate/pointers/v1`, `spec-gate/matrix/v1`, `verification-run/v1`); changing their shape requires a new version.
- Tests must use temp git repos (`makeRepo` in `tests/helpers.ts`), never the working tree or a real project checkout.
- Do not commit secrets. Stage files by name. Do not add agent co-author trailers.
