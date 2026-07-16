## ADDED Requirements

### Requirement: The local signoff gate SHALL run the connector-conformance suite when the connector surface or the gate itself changes

`scripts/ci-mode.mjs signoff` (invoked as `pnpm ci:signoff`) SHALL run the connector-conformance test files (`stream-evidence-strategy-manifest.test.ts`, `coverage-policy-manifest-honesty.test.ts`, `connector-conformance.test.ts` under `packages/polyfill-connectors/src/`) before posting a success commit status, whenever the diff between `HEAD` and `--base` (default `origin/main`) touches `packages/polyfill-connectors/` OR the gate's own implementation (`scripts/ci-mode.mjs`, `scripts/ci-mode.test.mjs`, `package.json`, or the connector-conformance test files themselves). This closes the gap left by `.github/workflows/polyfill-connectors.yml` being explicitly non-blocking: those tests already catch a scaffolded or dishonest connector manifest, but ran on no gate that actually blocks merge under local CI mode. Including the gate's own implementation in the trigger surface prevents a change to the gate from skipping the exact suite it exists to enforce.

There SHALL be no bypass flag. If the diff between `HEAD` and `--base` cannot be computed (missing base ref, shallow clone), `signoff` SHALL fail outright rather than treat the gate as not required.

#### Scenario: A PR changes a connector manifest under local CI mode

**WHEN** a contributor runs `pnpm ci:signoff` and the diff against `origin/main` includes a file under `packages/polyfill-connectors/`
**THEN** `signoff` SHALL run the connector-conformance test files
**AND** SHALL NOT post a success status if any of them fail

#### Scenario: A PR changes only the gate's own implementation

**WHEN** the diff against `--base` includes `scripts/ci-mode.mjs` (or `scripts/ci-mode.test.mjs`, `package.json`, or a connector-conformance test file) but no path under `packages/polyfill-connectors/` otherwise
**THEN** `signoff` SHALL still run the connector-conformance test files
**AND** SHALL NOT post a success status if any of them fail

#### Scenario: A PR does not touch the connector package or the gate

**WHEN** the diff against `--base` includes no path under `packages/polyfill-connectors/` and does not touch the gate's own implementation
**THEN** `signoff` SHALL post its success status without running the connector-conformance suite

#### Scenario: The diff against base cannot be computed

**WHEN** `git merge-base`/`git diff` against `--base` fails (missing ref, shallow clone)
**THEN** `signoff` SHALL fail closed and SHALL NOT post any status

### Requirement: The local signoff gate SHALL always test the exact commit it signs

`signoff` SHALL refuse to post a status when the local worktree has uncommitted or unpushed changes. There SHALL be no dirty-worktree override flag. If `--sha` is provided, it SHALL equal the current `HEAD`; a mismatched `--sha` SHALL fail `signoff` rather than post a status for a commit whose code was not the code just tested.

#### Scenario: Worktree has uncommitted changes

**WHEN** `pnpm ci:signoff` runs against a worktree with uncommitted or unpushed changes
**THEN** `signoff` SHALL fail and SHALL NOT post any status

#### Scenario: --sha does not match HEAD

**WHEN** `pnpm ci:signoff -- --sha <sha>` is invoked with a `<sha>` different from the current `HEAD`
**THEN** `signoff` SHALL fail with an error naming both SHAs and SHALL NOT post any status

### Requirement: The local signoff gate SHALL exercise itself when its own implementation changes

When the diff against `--base` touches the gate's own implementation (`scripts/ci-mode.mjs`, `scripts/ci-mode.test.mjs`, `package.json`, or the connector-conformance test files it runs), `signoff` SHALL run BOTH `ci:mode:test` AND the connector-conformance test files (per the preceding requirement) before posting a success status — not one in place of the other. A change that weakens or breaks the gate cannot sign itself off without first exercising both its own unit tests and the conformance suite it wraps.

#### Scenario: A PR edits scripts/ci-mode.mjs

**WHEN** the diff against `--base` includes `scripts/ci-mode.mjs`
**THEN** `signoff` SHALL run `ci:mode:test`
**AND** SHALL also run the connector-conformance test files
**AND** SHALL NOT post a success status if either fails
