## Why

A 2026-07-14 forensic pass (`tmp/workstreams/2026-07-14-health-regression/chatgpt-deploy-durability-design.md`)
diagnosed dynamic n.eko browser-surface containers — which hold the live,
credential-bearing ChatGPT Chromium process the `retain-credential-boundary-surface-process`
change deliberately keeps alive — as vulnerable to an ordinary `docker compose
down`/`up` redeploy. Its proposed fix (stop the allocator from emitting a
colliding `com.docker.compose.service` label) targeted a container-removal
mechanism that is not present in current code: `neko-surface-allocator-server.ts`
only ever sets `org.pdpp.reference.neko.*` labels, confirmed by
`reference-implementation/test/neko-surface-allocator-server.test.js`. Compose's
`down` container sweep matches on `com.docker.compose.service`, so allocator
containers were never matched by that mechanism as currently written.

The durability gap that remains is one layer down, at the network. Dynamic
surfaces attach to `PDPP_NEKO_DOCKER_NETWORK` (`docker-compose.neko.yml:97`),
currently set to `${COMPOSE_PROJECT_NAME:-pdpp}_default` — Compose's own
implicit default project network. No compose file in this repo declares a
`networks:` top-level key or any `external: true` network. `docker compose
down` unconditionally attempts to remove every project network as part of
its teardown, not gated on `--remove-orphans`. Docker refuses to remove a
network with an attached container (`network has active endpoints`); this
repo's own `scripts/docker-neko-dynamic-allocator-smoke.sh` demonstrates the
failure mode indirectly — its `cleanup()` force-removes allocator-owned
containers *before* calling `down --remove-orphans`, specifically so that
network-remove step succeeds, which only makes sense if a live-attached
container would otherwise block or degrade it.

So today: an ordinary `docker compose down` does not destroy the ChatGPT
browser containers (labels already protect them), but it does attempt to
tear down the network those containers and the `reference`/`neko-allocator`
services depend on for reachability, leaving a broken or partially-removed
network and an unpredictable subsequent `up`. The canonical deploy path,
`scripts/reference-stack.sh`, never calls `down`, so this is not the exact
mechanism of the 07-11 incident — but `docker-smoke.sh` and
`railway-sqlite-restart-smoke.sh` already call `down --remove-orphans`
against project-scoped compose invocations, and nothing prevents a future
teardown/redeploy path or manual operator action from doing the same against
the live project. Ordinary deploy/down-up SHALL preserve both dynamic
surface container identity and networking; only genuine explicit container
loss (host reboot, OOM, manual `docker rm`) should yield the existing
one-clean-`session_required`-repair behavior.

## What Changes

- Give dynamic n.eko surfaces a dedicated Docker network that the allocator
  creates and owns (idempotent create-if-missing at allocator startup),
  declared in compose files as `external: true` so Compose attaches
  `reference`/`neko-allocator` to it for service-DNS reachability but never
  creates or removes it. `docker compose down`, with or without
  `--remove-orphans`, only ever manages networks it created itself; an
  externally-managed network is invisible to that teardown regardless of
  what remains attached to it.
- Change `PDPP_NEKO_DOCKER_NETWORK`'s default from a `COMPOSE_PROJECT_NAME`-
  interpolated value to a fixed, project-independent name, since the
  network's whole purpose is to sit outside any one Compose project's
  lifecycle.
- Add an idempotent `docker network create` pre-step to `scripts/reference-stack.sh`
  ahead of `docker compose up`, because `external: true` networks must exist
  before Compose can attach any service to them, including on a cold start
  before any allocator code has run.
- Add Docker-level acceptance coverage (throwaway, opt-in smoke script)
  proving the same container ID survives a real `docker compose down` +
  `docker compose up -d` cycle and remains reachable afterward.
- No change to `@opendatalabs/remote-surface` — this is Docker/Compose
  orchestration, entirely reference-owned per the existing "Dynamic n.eko
  allocation SHALL consume package seams without owning streaming
  extraction" requirement.
- No boot-time adopt-sweep added: investigated and found unnecessary — the
  existing `reconcileSurfacesWithAllocator` boot reconciliation already
  re-validates every lease-store row against the allocator, and since this
  change keeps containers running (not destroyed) and their lease-store rows
  survive (Postgres is an untouched named volume across `down`/`up` without
  `-v`), there is no demonstrated identity gap requiring new adopt logic.

## Capabilities

- Modified: `reference-implementation-architecture`

## Impact

- `reference-implementation/server/neko-surface-allocator-server.ts` —
  idempotent network-ensure step.
- `docker-compose.neko.yml` — `external: true` network declaration, service
  attachment, `PDPP_NEKO_DOCKER_NETWORK` default.
- `scripts/reference-stack.sh` — idempotent pre-create step.
- New Docker acceptance smoke script (opt-in, mirrors
  `scripts/docker-neko-dynamic-allocator-smoke.sh` conventions).
- `reference-implementation/test/neko-surface-allocator-server.test.js` —
  unit coverage for idempotent network-ensure and non-project-scoped naming.
