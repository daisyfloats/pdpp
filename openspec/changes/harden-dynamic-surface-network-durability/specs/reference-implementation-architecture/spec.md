## ADDED Requirements

### Requirement: Dynamic n.eko surfaces SHALL survive an ordinary Compose redeploy

Dynamic n.eko surface containers and the network they depend on for
reachability SHALL NOT be destroyed or torn down as a side effect of an
ordinary `docker compose down` and `docker compose up` cycle against the
reference's Compose project. The network dynamic surfaces attach to SHALL be
externally managed (created and owned outside the Compose project's own
lifecycle), not a Compose-created project network subject to unconditional
removal on `down`.

#### Scenario: An operator runs `docker compose down` followed by `docker compose up`

- **WHEN** an operator or script runs `docker compose down` (with or without
  `--remove-orphans`) against the reference's Compose project, followed by
  `docker compose up`
- **THEN** any live dynamic n.eko container SHALL still be running afterward
  under the same container id
- **AND** `reference` and the n.eko allocator SHALL still be able to reach it
  over the network
- **AND** no ChatGPT (or other retained-surface) connection SHALL require
  re-authentication as a result

#### Scenario: The dynamic-surface network does not yet exist

- **WHEN** the reference stack starts cold, before the dynamic-surface
  network has ever been created
- **THEN** either the deploy script or the allocator itself SHALL create the
  network idempotently before any service attaches to it
- **AND** a concurrent creation race SHALL NOT be treated as a startup
  failure

#### Scenario: Genuine container loss still occurs

- **WHEN** a dynamic n.eko container's process is genuinely lost (host
  reboot, OOM-kill, image change forcing recreate, or an operator directly
  removing the container outside Compose)
- **THEN** the existing single clean `session_required` repair behavior
  SHALL apply unchanged
- **AND** this requirement SHALL NOT be read as promising recovery from
  genuine process loss
