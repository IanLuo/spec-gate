# spec-gate

Deterministic verification gate CLI for locked specs (specs-artifact v1 / verification-protocol v1).

This is M0 + M1 + M2 + M3: TypeScript scaffold, fixtures and tests, the read-only commands `pointers` and `matrix`, `verify` with its run record and logs, `publish` for append-only evidence publishing, and the CI workflow template `templates/spec-gate.yml`. There are no receipts or signing, no branch-protection automation, and no Orca automation.

Runtime: Bun 1.5.0 (tested with Bun 1.5.0; `@types/bun` 1.5.0; pinned in the Nix flake).

## Commands

```
spec-gate --version
spec-gate pointers --base <ref> [--repo <path>] [--json]
spec-gate matrix --base <ref> --head <ref> [--repo <path>] [--json]
spec-gate verify --base <ref> --head <ref> --out <dir> [--repo <path>] [--not-impacted <file>] [--jobs <n>] [--json]
spec-gate publish --out <dir> [--repo <path>] [--remote origin] [--branch verification-records] [--json]
```

- `--repo <path>` defaults to the current working directory.
- `--json` prints the versioned report schema. Without it, a human summary is printed on stdout (errors on stderr).
- No skip, assume, or override flags exist. Unknown flags exit 2.
- Every grading input is read from the base commit (`git show <base>:<path>` and history on `<base>`). The worktree and later commits are never read. `matrix --head` resolves and records the head commit in the report; it does not grade head content.
- `verify` additionally builds the merged result of `--base` and `--head` in a detached worktree, runs the manifest's bound runnable commands there, and writes `<out>/run.json` plus per-check logs.
- `--out <dir>` (verify, required) is created if missing. An existing `<out>/run.json` is never overwritten: `verify` refuses and exits 2.
- `--out <dir>` (publish, required) is a completed run directory written by `verify` (`run.json` plus referenced logs).
- `--remote <name>` (publish, default `origin`) and `--branch <name>` (publish, default `verification-records`) select the evidence remote and branch. There is no force, overwrite, or skip flag.
- `--not-impacted <file>` (verify, optional) points to the reviewer-supplied JSON of `not_impacted` reasons.
- `--jobs <n>` (verify, optional, default `1`) runs up to `n` planned checks concurrently. Within one check, `command` then `contract_command` stay sequential. Record order, log file names, verdicts, rollup, and exit codes are the same as with `--jobs 1`. Invalid values (non-integer, `0`, negative) exit 2 as a bad argument.

### Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Clean / ok. `pointers`: every active spec claim resolves and history is recorded. `matrix`: built with a valid manifest and every required `(claim_id, scope)` bound. `verify`: every enforced check is `pass` or valid `not_impacted`, no stale pointer, no matrix defects; record written. `publish`: evidence commit created and pushed. |
| 1 | Not clean. `pointers`: result `not_clean` (stale or unresolved pointer, unrecorded update/removal, unparsed claim/record, no active specs, no claims). `matrix`: result `not_clean` (any defect: pointer/history issue, manifest missing, unparsed item, missing/invalid/duplicate/mismatched entry, UI binding failure, invalid claim, no specs/claims). `verify`: not clean (enforced `fail` or `not_run`, missing binding, stale pointer, invalid `not_impacted` reason); record and logs are still written. The matrix is still emitted with `not_run` entries. |
| 2 | Could not run: bad arguments, not a git repo, bad ref, manifest TOML parse error or structural error (`manifest_parse_error`, `manifest_invalid`), merge conflict or plumbing failure (`merge_conflict`, `merge_failed`), existing `run.json` (`run_exists`), unreadable or malformed `--not-impacted` file (`not_impacted_invalid`), or output write failure (`run_write_failed`). `publish`: missing or invalid run directory (`run_missing`, `run_invalid`), missing referenced log (`log_missing`), evidence already on the branch for `merged_commit` (`evidence_exists`), remote/fetch failure (`remote_failed`), rejected push (`push_rejected`), or plumbing failure (`publish_failed`). With `--json`, an error report with `result: "error"` is printed. |

In `matrix`, bound checks carry `verdict: "not_run"` and `reason: "not_executed"` because `matrix` does not execute commands. A completely bound, defect-free matrix is `ok` and exits 0. `verify` applies the same binding, executes bound runnable checks, and applies rollup rules from `src/rollup.ts`.

## JSON schemas

### `spec-gate/pointers/v1`

```json
{
  "schema": "spec-gate/pointers/v1",
  "base": "<full sha>",
  "base_ref": "<ref>",
  "result": "clean | not_clean | error",
  "errors": [{ "code": "...", "message": "...", "file": "optional", "line": 0 }],
  "active_specs": ["docs/spec.md"],
  "claims": [{
    "spec": "docs/spec.md",
    "claim_id": "SPEC-1",
    "title": "...",
    "status": "current | invalid",
    "line": 5,
    "verdict": "ok | not_run",
    "reasons": ["reason_code"],
    "pointers": [{
      "document": "system-design",
      "section": "section-slug",
      "recorded_sha256": "<64 hex>",
      "resolved_path": "docs/system-design.md | null",
      "current_sha256": "<64 hex> | null",
      "verdict": "ok | stale",
      "reasons": ["..."],
      "detail": "... | null",
      "line": 11
    }],
    "history_events": [{
      "commit": "<sha>",
      "kind": "updated | removed",
      "pointer_before": "doc#section @ sha256:<hex> | none",
      "pointer_after": "doc#section | none",
      "new_sha256": "<64 hex> | n/a",
      "cleared": true,
      "reason": "reason_code | null"
    }]
  }],
  "unparsed": [{ "file": "...", "line": 0, "code": "...", "message": "..." }],
  "summary": { "active_specs": 1, "claims": 1, "ok": 1, "not_run": 0 }
}
```

### `spec-gate/matrix/v1`

```json
{
  "schema": "spec-gate/matrix/v1",
  "base": "<full sha>",
  "base_ref": "<ref>",
  "head": "<full sha>",
  "head_ref": "<ref>",
  "result": "ok | not_clean | error",
  "errors": [{ "code": "...", "message": "...", "file": "optional", "line": 0 }],
  "active_specs": ["docs/spec.md"],
  "manifest": { "path": "verifier.toml", "present": true, "entries": 1, "valid_entries": 1, "invalid_entries": 0 },
  "claims": [{
    "spec": "docs/spec.md",
    "claim_id": "SPEC-1",
    "title": "...",
    "status": "current | invalid",
    "line": 5,
    "verdict": "pass | fail | not_run | not_impacted",
    "reasons": ["reason_code"],
    "pointer_verdict": "ok | not_run",
    "pointer_reasons": ["reason_code"],
    "checks": [{
      "scope": "unit",
      "oracle": "assertion",
      "double_allowed": "n/a",
      "bound": true,
      "verdict": "not_run",
      "reason": "not_executed",
      "detail": null,
      "gate": "enforce | observe | null",
      "tier": "cheap | invariant | e2e | null",
      "command": "... | null",
      "contract_command": "... | null",
      "environment": "... | null",
      "visual_design": "... | null",
      "rendering_environment": "... | null",
      "manifest_line": 1
    }]
  }],
  "unparsed": [{ "file": "...", "line": 0, "code": "...", "message": "..." }],
  "summary": { "claims": 1, "checks": 1, "bound": 1, "unbound": 0 }
}
```

## Document conventions

### Lock markers and active specs

A lock marker is an HTML comment on its own line (fenced code blocks are skipped):

```
<!-- specs:locked:<sha> <YYYY-MM-DD> type=<spec|system-design|architecture|visual-design> -->
```

Legacy markers without `type=` (such as `<!-- design:locked:da7ba99 2026-12-10 -->`) are ignored as active specs. An active spec is a locked document with `type=spec` and no `Superseded by:` line. Zero active specs fails closed (`no_active_specs`); multiple active specs are all graded.

### Sections and pointer hashes

Markdown is parsed with `commonmark` 0.31.2. Only top-level headings count. Heading text is rendered, trimmed, and slugged with `github-slugger` (stateless; duplicates are not suffixed and are reported as `duplicate_slug`). A section runs from its heading line start byte to the next top-level heading of equal or higher level (or EOF). YAML front matter at the top (line 1, or after leading one-line HTML comments and blank lines; closed by `---` or `...`) is blanked while preserving byte offsets. An unclosed front matter fails closed. The hash is SHA-256 over the exact section bytes with no normalization.

### Claims

A claim block is a top-level level-3 heading `### <ID>: <title>` (`ID` matches `[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-\d+[A-Za-z0-9]*`) with bullet fields:

```
### SPEC-1: Title

- **Rule**: ...
- **Pass**: ...
- **Reject**: ...
- **Verify**: unit, integration | oracle: assertion | double allowed: yes
- **Points to**: system-design#section-slug @ sha256:<64 hex>; architecture#other @ sha256:<64 hex>
- **From**: docs/spec.md
- **Status**: current
```

- Scopes: `unit`, `integration`, `E2E`, `UI`. Oracles: `assertion`, `property`, `differential`, `formal`, `aria`, `screenshot`, `metric`, `review`, `manual`.
- `double allowed` is `yes` or `no` for `integration` (default `no`) and `n/a` otherwise.
- `Status`: `current`, `superseded` (requires `Replaced by: <ID>`), or `open` (fails closed with `claim_status_open`).
- `Points to: none` is allowed. Otherwise a semicolon-separated list of `document#section @ sha256:<64 hex>`, where `document` is a logical name (`system-design`, `architecture`, `visual-design`) or a repo-relative path.
- Logical names resolve to the unique active locked document of that type (zero → `pointed_document_not_found`, more than one → `pointed_document_ambiguous`). Explicit paths must be locked and follow `Superseded by:` chains; missing, unlocked, `N/A`, or looping chains fail closed.

### History and recheck records

For each active spec, locked `type=spec` versions reachable at the base are walked in order via `git log --reverse`. The baseline is the later of the first version containing the claim ID and the first version containing a `## Recheck and resolution records` heading. Each step compares consecutive versions. An updated pointer is one whose document/section/sha changed; a removal is a pointer that disappeared.

Records are read only from the spec at the base. Retention is append-only: dropping a record re-exposes the event. One record per line (or blank-line-separated multi-line block):

```
- claim_id: SPEC-1; pointer_before: system-design#section @ sha256:<old hex>; pointer_after: system-design#section; new_sha256: <new hex>; meaning_unchanged: yes; owner_approval: alice
```

- `pointer_before`: full pointer, `none`, or `not_found`.
- `pointer_after`: `doc#section` (no hash), `none`, or `not_found`.
- `new_sha256`: 64 hex, `n/a` for a removal, or `not_found`.
- A record clears an event only when `meaning_unchanged: yes`, `owner_approval` is not empty/`no`/`none`/`n/a`/`false`/`-`, `new_sha256` matches the new hash (or `n/a` for removal), and `not_found` is not used.
- Replacement records may pair a removed pointer (`pointer_before` old full pointer) with an added pointer (`pointer_after` new doc#section). Added pointers can use `pointer_before: none`.

### Manifest `verifier.toml`

At the base root, parsed with `smol-toml`, strict keys, `[[check]]` array of tables:

```toml
[[check]]
claim_id = "SPEC-1"
scope = "unit"                      # unit | integration | E2E | UI
oracle = "assertion"
command = "bun test"                # required for runnable oracles
tier = "cheap"                      # cheap | invariant | e2e
gate = "enforce"                    # enforce | observe
environment = "local"               # required for runnable oracles
# optional for non-runnable oracles (review, manual):
# command, environment
# required for integration + double allowed: yes:
contract_command = "bun run contract"
# required for UI + screenshot:
visual_design = "visual-design"     # logical name or repo-relative path to active locked type=visual-design
rendering_environment = "chromium-linux"
```

- Runnable oracles: `assertion`, `property`, `differential`, `formal`, `aria`, `screenshot`, `metric`.
- `integration` + `double allowed: yes` requires `contract_command` (`double_contract_missing`).
- `UI` + `screenshot` requires `visual_design` to resolve to an active locked `type=visual-design` doc, and `rendering_environment` to equal the `environment: <value>` line inside that doc's `## Rendering environment` section.
- Each required `(claim_id, scope)` must match exactly one valid entry. Duplicate, invalid, or missing entries are `not_run` with the matching reason.
- Unknown top-level keys, a non-array `check`, or TOML parse errors exit 2 (`manifest_invalid`, `manifest_parse_error`). Invalid individual entries are reported with their `[[check]]` line number.
- `tier` and `gate` are recorded on checks; `matrix` does not execute commands. `verify` executes bound runnable checks in tier order and applies the rollup rules (`fail > not_run > not_impacted > pass`, observed failures non-blocking, stale always blocking) from `src/rollup.ts`.

## Verify and the run record

`spec-gate verify --base <ref> --head <ref> --out <dir> [--repo <path>] [--not-impacted <file>] [--jobs <n>] [--json]`

1. Grading inputs (specs, pointed docs, records, `verifier.toml`, `flake.lock`, visual design) come only from the base commit, using the same `pointers`/`matrix` code as M1.
2. The merged subject is built with plumbing: `git merge-tree --write-tree <base_tip> <head_tip>`, `git commit-tree <tree> -p <base_tip> -p <head_tip> -m ...`, then `git worktree add --detach <tmp> <merged>`. The detached worktree is removed on exit. A merge conflict or plumbing failure exits 2.
3. Checks run in tier order: `cheap` -> `invariant` -> `e2e`, continuing later tiers after a failure. Only bound checks with runnable oracles are executed; stale pointers, missing bindings, oracle mismatches, missing double contracts, and UI binding failures stay `not_run` with their M1 reason and are never executed. A failing check never stops later checks. With `--jobs <n>`, up to `n` planned checks run concurrently; `run.json` order, verdicts, logs, and exit codes do not depend on finish order, and a check's `contract_command` still runs after its own `command`.
4. Each command runs verbatim inside the merged worktree in the manifest's `environment`: `nix` (or `nix:*`, `nix-*`, `nix ...`) uses `nix develop <worktree> --command bash -lc <command>`; every other value uses a plain shell `bash -lc <command>`.
5. Exit 0 = `pass`; non-zero = `fail` with the exit code (`command_failed`). `gate = "observe"` failures are reported but do not block a clean result. When `contract_command` is present on a bound check it runs as part of that check (`<claim_id>.<scope>.contract.log`); a failing contract makes the check `fail` (`contract_failed`).
6. UI `screenshot` checks bind only to the locked visual design's rendering environment (M1 matrix binding). A missing visual-design name or a mismatched rendering environment is `not_run`.
7. `verify` exits 0 when clean, 1 when not clean (record written), and 2 when it could not run (no record written).

### `--not-impacted` file

A JSON object mapping claim id to a non-empty reason, or to an object of scope -> non-empty reason:

```json
{
  "SPEC-1": "unit behavior unchanged; only src/a.ts changed",
  "SPEC-2": { "unit": "unit unaffected by src/a.ts", "E2E": "E2E path unaffected by docs/a.md" }
}
```

- A reason is accepted only when it names a changed path (or its basename) from the merged diff (base tip -> merged commit) and ties to the check's scope (case-insensitive scope token, e.g. `unit`, `integration`, `E2E`, `UI`).
- A bound check with an accepted reason is not executed and gets verdict `not_impacted`. A flat claim-level reason must tie to every scope it is applied to; use the per-scope object form when scopes differ.
- An untied reason makes that check `not_run` with `not_impacted_reason_invalid` (the command is not run).
- Stale or unbound checks never become `not_impacted`.
- Unreadable, non-JSON, or structurally invalid files exit 2 (`not_impacted_invalid`). No `not_impacted` verdict is ever inferred without an entry.

### Logs

- `<out>/<claim_id>.<scope>.log`: verbatim stdout followed by stderr of the check command.
- `<out>/<claim_id>.<scope>.contract.log`: same for `contract_command`.
- `<out>/<claim_id>.<scope>.counterexample.*`: reserved for future script output.
- Paths in `run.json` are relative to `<out>`. The record's `merged_commit` binds logs to the merged subject.

### Run record `verification-run/v1` fields

`<out>/run.json` is written on every run that reaches grading (clean or not). It always carries `"label": "provisional"`; it is not a signed receipt and has no signer.

| Field | Meaning |
| --- | --- |
| `schema` | `"verification-run/v1"` |
| `label` | `"provisional"` (phase 1–3; never a signed receipt) |
| `tool` | `{ "name": "spec-gate", "version": "<version>" }` |
| `timestamp` | ISO 8601 UTC time the record was written |
| `base_ref`, `head_ref` | refs as passed on the command line |
| `base_tip`, `head_tip` | full commit SHAs resolved from the refs |
| `merged_commit` | full SHA of the `commit-tree` merge commit (`-p base_tip -p head_tip`) |
| `flake_lock_sha256` | SHA-256 of `flake.lock` at the base tip, or `null` if absent |
| `clean` / `result` | overall clean boolean; `"clean"` or `"not_clean"` |
| `stale` | list of claims whose pointer check failed or that failed to parse (`spec`, `claim_id`, `status`, `reasons`) |
| `errors`, `unparsed`, `active_specs`, `manifest` | M1 matrix inputs and defects as reported by `matrix` |
| `claims` | per claim: `spec`, `claim_id`, `title`, `status`, `line`, `verdict` (rollup), `reasons`, `pointer_verdict`, `pointer_reasons`, `stale`, and `checks` |
| `rollups.claims` | `claim_id -> verdict` rollup |
| `rollups.scopes` | `claim_id -> scope -> verdict` |
| `rollups.clean` | same value as top-level `clean` |
| `summary` | counts: `claims`, `checks`, `pass`, `fail`, `not_run`, `not_impacted` |

Each `claims[].checks[]` entry has:

| Field | Meaning |
| --- | --- |
| `spec`, `claim_id`, `scope`, `oracle`, `double_allowed` | claim/check identity from the base spec and manifest |
| `gate`, `tier` | manifest gate mode (`enforce`/`observe`) and tier (`cheap`/`invariant`/`e2e`), or `null` when unbound |
| `bound` | matrix binding result; unbound checks are never executed |
| `verdict` | `pass` \| `fail` \| `not_run` \| `not_impacted` |
| `reason`, `detail` | reason code and extra detail (`null` when `pass`) |
| `not_impacted_reason` | accepted reviewer reason when `verdict` is `not_impacted` |
| `environment` | manifest environment name |
| `pinned_environment` | `{ flake_lock_sha256, browser, fonts, platform }`; UI screenshot checks carry the locked visual design's `browser`/`fonts`/`platform`, others `null` |
| `command` | verbatim manifest command |
| `cwd` | merged worktree path where the command ran (`null` if not executed) |
| `exit_code`, `duration_ms` | command exit code and elapsed milliseconds (`null` if not executed) |
| `log` | log path relative to `<out>` (`<claim_id>.<scope>.log`) |
| `contract_command`, `contract_exit_code`, `contract_duration_ms`, `contract_log` | optional contract check command and its result/log (`null` when not run) |
| `visual_design`, `rendering_environment`, `manifest_line` | M1 manifest binding fields |

With `--json`, `verify` prints this record on success; on exit 2 it prints an error report with `schema`, `result: "error"`, `label`, `tool`, `timestamp`, `base_ref`, `head_ref`, and `errors`.

Per-claim rollup precedence is `fail > not_run > not_impacted > pass`. `clean` requires every enforced check to be `pass` or valid `not_impacted`; observed results are reported but non-blocking, and stale pointers always block.

## Publish and the evidence branch

`spec-gate publish --out <dir> [--repo <path>] [--remote origin] [--branch verification-records] [--json]`

1. Reads a completed run directory: `<out>/run.json` must exist, parse as JSON, have `schema: "verification-run/v1"`, `label: "provisional"`, a full-SHA `merged_commit`, and an array `claims`; every non-null `log` and `contract_log` referenced by a check must be a clean relative path that exists as a file in `<out>`. Missing or invalid input exits 2 and changes nothing.
2. Branch layout on the target branch (`--branch`, default `verification-records`):

```
verification/runs/<merged_commit>/run.json
verification/runs/<merged_commit>/<log path from run.json>
verification/runs/<merged_commit>/<contract log path from run.json>
```

`<merged_commit>` is the full SHA from `run.json`; logs keep their paths relative to `<out>`.

3. Append-only. `publish` lists the remote branch with `git ls-remote` and fetches it when it exists (without writing `FETCH_HEAD`). If anything already exists at `verification/runs/<merged_commit>` on the fetched tip, it refuses with `evidence_exists` (exit 2) and changes nothing. Existing files and history are never rewritten or deleted, and no force/overwrite/skip flag exists.
4. Commit is built with git plumbing in a temporary index outside the repo: `read-tree` the fetched tip (or `--empty` for a new orphan root), `hash-object -w` + `update-index` each evidence file, `write-tree`, `commit-tree`. The parent is the fetched branch tip, or there is no parent when the branch does not exist yet, so the first publish creates an orphan root commit and later publishes add child commits. The target repo's working tree, index, and checked-out branch are not touched.
5. Pushes `refs/heads/<branch>` to `--remote` (default `origin`) without `--force`. A rejected push (for example non-fast-forward because the remote advanced concurrently) exits 2 with `push_rejected`; nothing is retried with force.
6. Human output prints `commit <full sha>`, `merged_commit <sha>`, and one `path <repo path>` line per written file. `--json` prints a `spec-gate/publish/v1` summary:

```json
{
  "schema": "spec-gate/publish/v1",
  "result": "ok | error",
  "remote": "origin",
  "branch": "verification-records",
  "merged_commit": "<full sha> | null",
  "commit": "<full sha> | null",
  "parent": "<full sha> | null",
  "root": true,
  "paths": ["verification/runs/<merged_commit>/run.json", "..."],
  "errors": []
}
```

On error, `result` is `"error"`, `merged_commit`/`commit`/`parent`/`root` are `null`, `paths` is `[]`, and `errors` carries `{ "code", "message" }`.

### Adopting the CI workflow

`templates/spec-gate.yml` is a GitHub Actions template (not executed on GitHub from this repo):

- Copy it to `.github/workflows/spec-gate.yml` in a repo that has locked specs, pointed docs, and `verifier.toml` at the root.
- Pin `SPEC_GATE_REV` to a reviewed `spec-gate` commit SHA. It is a grading input: never run a branch or an unreviewed revision.
- The template triggers on `pull_request` (`opened`, `synchronize`, `reopened`) and on `push` to the default branch (`main`; change `branches:` if yours differs). It sets `fetch-depth: 0` and `permissions: contents: write` (needed to push `verification-records`).
- PR job: runs `spec-gate verify --base origin/<base_ref> --head <pr head sha> --out <dir>`, captures the exit code, runs `spec-gate publish` whenever `run.json` exists (including when verify exits 1, so non-clean evidence is still recorded), then exits with verify's code if verify failed, otherwise with publish's code if publish failed, otherwise 0. A publish failure fails the job when verify succeeded; a verify failure keeps verify's exit code.
- Base-push job: runs `spec-gate pointers --base <sha>`; a non-zero exit fails the job and is the drift signal.
- Private repo access: `IanLuo/spec-gate` is private, so `nix run github:IanLuo/spec-gate/<rev>` needs a token. Either give Nix an `access-tokens = github.com=<token>` entry (for example through `NIX_CONFIG`) with read access to `IanLuo/spec-gate`, or add a checkout step for the pinned revision and run it from disk instead:
  ```yaml
  - uses: actions/checkout@v4
    with:
      repository: IanLuo/spec-gate
      ref: <pinned rev>
      path: spec-gate-tool
      token: ${{ secrets.SPEC_GATE_READ_TOKEN }}
  # then: nix run ./spec-gate-tool -- verify ...
  ```
- The evidence branch is created on the first publish as an orphan root commit and updated by appending child commits; it is never merged with code branches. Phase 1–3 results are provisional and informational only, not a required merge gate.

## Reason codes

- Pointers: `pointed_section_changed`, `pointed_section_not_found`, `pointed_document_not_found`, `pointed_document_ambiguous`.
- History/records: `pointer_update_unrecorded`, `pointer_removal_unrecorded`, `record_meaning_changed`, `record_not_approved`, `record_unresolved`, `record_sha_mismatch`, `record_malformed`, `history_unavailable`.
- Parse/status: `claim_parse_error`, `pointer_parse_error`, `claim_status_open`, `record_parse_error`.
- Global: `no_active_specs`, `no_claims_found`, `manifest_missing`, `manifest_parse_error`, `manifest_invalid`, `manifest_entry_missing`, `manifest_entry_invalid`, `manifest_entry_duplicate`, `oracle_mismatch`, `double_contract_missing`, `ui_visual_design_missing`, `ui_rendering_environment_missing`, `ui_rendering_environment_mismatch`, `stale_pointer`, `not_executed`.
- Verify execution: `command_failed`, `contract_failed`, `not_impacted_reason_invalid`.
- Publish: `run_missing`, `run_invalid`, `log_missing`, `evidence_exists`, `remote_failed`, `push_rejected`, `publish_failed`.
- CLI/runtime: `usage_error`, `not_a_git_repo`, `bad_ref`, `merge_conflict`, `merge_failed`, `run_exists`, `run_write_failed`, `not_impacted_invalid`, `internal_error`.

## Development

```
bun install --frozen-lockfile
bun test
bun run typecheck
bun run build            # bun build --compile --outfile spec-gate src/cli.ts
./spec-gate --version
```

Nix:

```
nix develop              # Bun 1.5.0 shell
nix build                # ./result/bin/spec-gate
nix run . -- --version
```

The flake pins the official Bun 1.5.0 release binaries by SHA-256 per platform (nixpkgs unstable carried 1.4.5). Supported systems are `aarch64-darwin`, `aarch64-linux`, and `x86_64-linux`. The dependency FOD installs production dependencies only, so its hash is the same on every system.
