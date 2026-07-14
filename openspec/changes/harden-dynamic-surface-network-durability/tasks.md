## 1. Allocator: idempotent network ownership

- [x] Add `ensureNetworkExists()` to `neko-surface-allocator-server.ts`, called once at allocator startup before serving requests: inspect `GET /networks/{name}`, create via `POST /networks/create` on 404, treat a 409 race as success (re-inspect to confirm).
- [x] No change to `NetworkMode: this.#options.network` container-create wiring — same option, now pointing at an allocator/script-owned network.

## 2. Compose + deploy script wiring

- [x] `docker-compose.neko.yml`: declare the dynamic-surface network `external: true`, attach `reference` and `neko-allocator` to it in addition to their existing network(s).
- [x] Change `PDPP_NEKO_DOCKER_NETWORK` default from `${COMPOSE_PROJECT_NAME:-pdpp}_default` to a fixed, project-independent name.
- [x] `scripts/reference-stack.sh`: add an idempotent `docker network create` pre-step ahead of `docker compose up`.

## 3. Tests

- [x] Unit: `ensureNetworkExists` inspects first, creates only on 404, treats 409 as success.
- [x] Unit: regression guard — the configured network name is never derived from `COMPOSE_PROJECT_NAME`.
- [x] Unit: compose file regression guard — `pdpp_neko_dynamic` is declared `external: true` and its env default is not `COMPOSE_PROJECT_NAME`-derived.
- [x] Docker acceptance (opt-in smoke script): acquire a dynamic surface, run `docker compose down` (no flags) then `docker compose up -d`, confirm same container ID (and unchanged `StartedAt`) survives and remains reachable through the allocator. Run live: PASSED.

## 4. Docs

- [x] `tmp/workstreams/2026-07-14-health-regression/chatgpt-deploy-fix.md`: design decision, rejected alternatives, tests, residual live oracle, HEAD SHA.

## 5. Validation

- [x] `openspec validate harden-dynamic-surface-network-durability --strict`
- [x] `openspec validate --all --strict`
- [x] Focused allocator unit test file green (33/33).
- [x] `docker compose config` clean against modified compose files (no daemon mutation).
- [x] `tsc --noEmit` clean.
- [x] Docker acceptance smoke run locally against a throwaway project name (not the live host) — passed.

## 6. Revision (independent review 2026-07-14, commit eea1689ab): REVISE findings fixed

Independent review found two regressions in the first cut:

- [x] **High**: `docker-neko-network-durability-smoke.sh` inherited `COMPOSE_PROJECT_NAME`/`PDPP_NEKO_DOCKER_NETWORK` from the caller's shell, so a caller whose environment already pointed at the live project could make the "throwaway" smoke's `down --remove-orphans` and unconditional `network rm` mutate the LIVE stack. Fixed: the script no longer reads either variable from the inherited environment at all — both identifiers are always synthesized fresh (PID + random suffix) and cross-checked against a denylist of known live/default names (`pdpp`, `pdpp_default`, `pdpp-reference`) as defense in depth.
- [x] **Medium**: `scripts/reference-stack.sh`'s `ensure_dynamic_surface_network` used a plain `inspect || create` pattern, not race-tolerant against a concurrent creator (a parallel deploy invocation, or the allocator's own startup check) creating the network between the inspect and the create. Fixed: create-then-tolerate-failure-then-confirm-via-inspect, mirroring the allocator's own `ensureNetworkExists` create-then-tolerate-409 idiom; fails closed only if the network can neither be found nor created after that.
- [x] Added `reference-implementation/test/reference-stack-network-durability.test.js` (5 tests, fake-`docker`-on-`PATH` harness, no real daemon required): proves the smoke never emits a live/default identifier to any docker call even when the caller's environment is poisoned with `COMPOSE_PROJECT_NAME=pdpp`/`PDPP_NEKO_DOCKER_NETWORK=pdpp_default`; proves two invocations synthesize distinct names; proves `ensure_dynamic_surface_network` tolerates a losing create-race, is a no-op when the network already exists, and fails closed on a genuine (non-race) failure.
- [x] Rerun full suite (38/38, up from 33), `tsc --noEmit`, `docker compose config`, and the real live Docker acceptance smoke — all green. Manually reproduced the reviewer's exact poisoned-env attack against a faked-unreachable docker on this machine (which has the real live `pdpp` stack running) and confirmed zero calls referenced `pdpp`/`pdpp_default`; confirmed the live stack (`pdpp-reference-1`, `pdpp_default`, live `pdpp-neko-chatgpt-*` containers) was untouched before and after.
