# spec-gate

Deterministic verification gate CLI for locked specs (specs-artifact v1 / verification-protocol v1).

This is M0 + M1 only: TypeScript scaffold, fixtures and tests, and two read-only commands, `pointers` and `matrix`. Commands are not executed. There is no `verify`, runner, receipt, CI workflow, or automation.

Runtime: Bun 1.5.0 (tested with Bun 1.5.0; `@types/bun` 1.5.0; pinned in the Nix flake).

## Commands

```
spec-gate --version
spec-gate pointers --base <ref> [--repo <path>] [--json]
spec-gate matrix --base <ref> --head <ref> [--repo <path>] [--json]
```

- `--repo <path>` defaults to the current working directory.
- `--json` prints the versioned report schema. Without it, a human summary is printed on stdout (errors on stderr).
- No skip, assume, or override flags exist. Unknown flags exit 2.
- Every grading input is read from the base commit (`git show <base>:<path>` and history on `<base>`). The worktree and later commits are never read. `matrix --head` resolves and records the head commit in the report; it does not grade head content.

### Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Clean / ok. `pointers`: every active spec claim resolves and history is recorded. `matrix`: built with a valid manifest and every required `(claim_id, scope)` bound. |
| 1 | Not clean. `pointers`: result `not_clean` (stale or unresolved pointer, unrecorded update/removal, unparsed claim/record, no active specs, no claims). `matrix`: result `not_clean` (any defect: pointer/history issue, manifest missing, unparsed item, missing/invalid/duplicate/mismatched entry, UI binding failure, invalid claim, no specs/claims). The matrix is still emitted with `not_run` entries. |
| 2 | Could not run: bad arguments, not a git repo, bad ref, manifest TOML parse error or structural error (`manifest_parse_error`, `manifest_invalid`). With `--json`, an error report with `result: "error"` is printed. |

In `matrix`, bound checks carry `verdict: "not_run"` and `reason: "not_executed"` because commands are not executed in M1. A completely bound, defect-free matrix is `ok` and exits 0.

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
- `tier` and `gate` are recorded on checks; rollup rules (`fail > not_run > not_impacted > pass`, observed failures non-blocking, stale always blocking) live in `src/rollup.ts` and are unit-tested, but `matrix` M1 does not execute commands or compute outcomes.

## Reason codes

- Pointers: `pointed_section_changed`, `pointed_section_not_found`, `pointed_document_not_found`, `pointed_document_ambiguous`.
- History/records: `pointer_update_unrecorded`, `pointer_removal_unrecorded`, `record_meaning_changed`, `record_not_approved`, `record_unresolved`, `record_sha_mismatch`, `record_malformed`, `history_unavailable`.
- Parse/status: `claim_parse_error`, `pointer_parse_error`, `claim_status_open`, `record_parse_error`.
- Global: `no_active_specs`, `no_claims_found`, `manifest_missing`, `manifest_parse_error`, `manifest_invalid`, `manifest_entry_missing`, `manifest_entry_invalid`, `manifest_entry_duplicate`, `oracle_mismatch`, `double_contract_missing`, `ui_visual_design_missing`, `ui_rendering_environment_missing`, `ui_rendering_environment_mismatch`, `stale_pointer`, `not_executed`.
- CLI/runtime: `usage_error`, `not_a_git_repo`, `bad_ref`, `internal_error`.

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

The flake pins the official Bun 1.5.0 release binaries by SHA-256 per platform (nixpkgs unstable carried 1.4.5).
