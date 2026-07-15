## 1. Evidence and contract

- [x] 1.1 Re-read the current H-E-B connector, manifest, fixture/test suite,
  H-E-B research, identity-boundary decision, owner report, and this change
  before implementation; preserve this change's no-crawl/no-inference scope.
- [x] 1.2 Confirm the existing `CaptureSession`, trace checkpoint, generic
  browser assistance, H-E-B session probe, and detail-gap interfaces cover
  the design. Add a runtime interface only if a narrow response-capture
  metadata seam is demonstrably missing; do not add protocol/core semantics.
  (Added `connectors/heb/order-item-discovery.ts` as the narrow, connector-
  local seam the design anticipated — no runtime/protocol change. This task
  built and unit-tested the standalone module only; it was NOT wired into
  the real order-detail path at this point — see 1.6.)
- [x] 1.3 Implement a dedicated, testable, opt-in GraphQL response-discovery
  mode that is distinct from `PDPP_CAPTURE_FIXTURES=1` (which additionally
  enables DOM/screenshot/record/trace capture) and restricted to exactly one
  owner-selected order-detail navigation: attach the observer immediately
  before that navigation, detach it in a `finally` block once the navigation
  resolves/fails/times out, filter to the exact H-E-B GraphQL origin/path and
  POST method, correlate the selected response to the navigation in memory
  only, never record request headers, cookies, credentials, or request body,
  and bound both candidate-response count and persisted body size. (As of
  this task, `discoverOrderItemNetworkResponse`/`runOrderItemNetworkDiscovery`
  existed and were fully unit-tested via a fake `DiscoveryPage`/`DiscoverySink`
  harness, but no production H-E-B run imported or called this module —
  `PDPP_HEB_DISCOVER_ORDER_ITEM_NETWORK=1` had no effect on a real run. See
  1.6 for the fix.)
- [x] 1.4 Implement ambiguous-candidate handling: if more than one filtered
  candidate response is observed for the one selected navigation and the
  allowlisted metadata cannot disambiguate which corresponds to it, discovery
  fails closed — nothing is persisted and no parser branch is selected.
- [x] 1.5 Add deterministic capture tests for: restricted-mode opt-in/off
  behavior (including that `PDPP_CAPTURE_FIXTURES=1` alone does not enable
  it), endpoint/method filtering, observer attach-before/detach-after the one
  navigation (including detach on navigation failure), safe allowlisted
  metadata only (no headers/cookies/body persisted), candidate-count/body-size
  bounds, ambiguous-candidate fail-closed with no branch selected, best-effort
  capture failure not affecting collection, and raw/scrubbed fixture
  boundaries.
- [x] 1.6 Wire the module built in 1.2/1.3 into the real H-E-B order-detail
  path: at the single shared choke point every detail fetch passes through
  (`resolveOrderDetail`/`fetchOrderDetail`, used by both old-gap recovery and
  forward scanning), attach the discovery observer immediately before the
  order-detail navigation and detach in a `finally` block, only when
  `isOrderItemDiscoveryEnabled()` is true and the run has not already spent
  its one-shot budget. Added `RunFlags.orderItemDiscoveryUsed`, set
  unconditionally before the navigation regardless of discovery's outcome, so
  at most one order-detail navigation is ever observed per run across
  recovery and forward scan. Discovery uses the existing `CaptureSession`
  (`deps.capture`) as its sink — no new capture subsystem. Fixed a
  navigation-error-masking bug found while wiring: discovery's own
  `navigate()` wrapper swallows a thrown navigation error into a diagnostic
  `{kind:"error"}` discovery result instead of rethrowing it, which would
  have silently turned a real navigation failure into a false "hydrated"
  detail outcome once discovery was live; the real error is now captured out
  of band and rethrown after discovery settles, so `fetchOrderDetail`'s
  existing failure classification is unaffected by discovery being active.
  Added `connectors/heb/order-item-discovery-wiring.test.ts` proving:
  flag-off zero observer use across any number of detail attempts,
  flag-on exactly one observed navigation shared across recovery and forward
  scan (whichever runs first spends the budget), `PDPP_CAPTURE_FIXTURES=1`
  alone still does not enable it, and a discovery failure (thrown navigation,
  throwing sink) never changes the real detail-fetch outcome or
  classification.

## 2. Structured orders with compatible fallback

- [x] 2.1 Add pure `__NEXT_DATA__` order extraction and boundary parsing for
  the captured `pageProps.orders[]` shape; parse unknown source data before
  use and retain row-level diagnostics.
- [x] 2.2 Prefer a valid structured row and fall back to current DOM parsing
  only for absent/malformed/unusable structured data. Keep existing order
  identity, cursor, record fields, and null semantics unchanged.
- [x] 2.3 Apply the exact `design.md` Decision 1 compatibility mapping per
  field, refined against direct inspection of the retained live captures
  (see the final report for the underlying evidence): `status` populated from
  `orderStatusMessageShort` (proven human-readable-message equivalent by
  definition — it literally is that field); `status_code` (nullable) added,
  populated from the distinct machine-readable `status` value (e.g.
  `PAYMENT_RECEIPTED`); `order_date` NOT populated from the structured
  timeslot — no capture pairs a structured row against its own DOM-rendered
  order_date for the same order, so truncation-equivalence is unproven and
  DOM stays authoritative; `fulfillment_method` NOT mapped from structured
  `fulfillmentType` — the only observed value (`CURBSIDE_DELIVERY`) appeared
  on pages whose DOM showed BOTH "Curbside at"/"Delivery to" text, so no
  evidenced value-to-value correspondence exists; `timeslot_start`,
  `timeslot_end`, `store_name`, `unfulfilled_count` added (nullable, exact
  names, evidenced with unambiguous meaning); `item_count` NOT populated from
  `productCount` — no paired DOM+structured capture proves identical meaning;
  `fulfillment_location` NOT replaced — no evidenced correspondence to
  `store.name`/`address.nickname`. Applied across types, schemas, emitted
  records, manifest views, and only evidence-supported query affordances.
- [x] 2.4 Hand-authored a minimal, structurally-faithful synthetic fixture at
  `connectors/heb/__fixtures__/orders-list-nextdata.html` transcribing the
  exact `__NEXT_DATA__` key/nesting shape observed in the retained live
  captures (`/home/tnunamak/.tmp/pdpp-heb-connector-0714/heb-live-html/
  {02,03,05,06,07}-orders-list.html`), with every PII value (orderId, store
  name/lat-long, address nickname, price) replaced by an obviously-synthetic
  placeholder — verified programmatically to contain none of the real
  observed values. Did not run the raw capture through the fixture-scrubber
  pipeline / a raw capture directory per owner mid-task safety steer (no live
  HTML ever staged in the git worktree, even temporarily); a dedicated
  connector scrub-rules.ts was not independently justified for this one
  fixture. Added unit/integration tests for precedence, malformed JSON,
  missing rows, per-row fallback, old DOM fixture compatibility, schema
  validation, and the NOT-populated fields above (each has an explicit test
  asserting the value stays null/DOM-authoritative, functioning as the
  semantic-equivalence gate documentation since no equivalence was provable).

## 3. Item-source and product-identity evidence gate

RESIDUAL (live-only, not attempted this pass): 3.1-3.5 require an owner-
attended authenticated browser session and a live restricted-discovery run
against the real order-detail GraphQL POST — no such session was available
in this deterministic implementation pass. The discovery MODE itself (task
1.3) is fully implemented and tested; only the live capture that would
select Branch A or B remains outstanding. `docs/research/
product-identity-enrichment-boundary-2026-07-15.md` (pre-existing) already
recommends the Branch-B-shaped default (`product_id` only, no `gtin`) as the
interim contract, consistent with the `04-order-detail.html` `__NEXT_DATA__`
capture showing zero GTIN/UPC/EAN evidence — but that capture is the
order-list-shaped `__NEXT_DATA__`, not the authenticated GraphQL response
this section requires, so it does not satisfy 3.2's evidence requirement on
its own. No `gtin` field was added to schema/manifest/types in this pass.

- [ ] 3.1 Owner-only prerequisite: ensure the separately owned browser-
  capacity lane has made an authenticated browser available. Do not change
  allocation/capacity code in this change.
- [ ] 3.2 With the dedicated restricted discovery mode opted in (task 1.3),
  perform one owner-attended order-detail discovery run scoped to that one
  navigation; retain raw evidence only in the gitignored capture sink, scrub
  a minimal synthetic response fixture, and record the operation name/
  response shape and, deterministically, whether a named field directly
  associated with a purchase line has GTIN/UPC/EAN semantics.
- [ ] 3.3 Branch A — named GTIN/UPC/EAN field exists: implement its
  fixture-backed structured item parser; add nullable scalar
  `gtin: string | null` to schema/manifest/types/emitted records, normalized
  per the evidenced field's actual code system and digit length (not a
  blanket 8/12/13/14-digit-equals-UPC assumption), with GS1 check-digit
  validation and a single connector/manifest-level `heb_order_items_graphql`
  provenance statement (no per-record provenance tag). Preserve `product_id`
  and line-item keys unchanged.
- [ ] 3.4 Branch B — no named GTIN/UPC/EAN field exists: do NOT add `gtin` to
  schema, manifest, types, or emitted records at all (not a per-record null —
  the field is absent from the contract). Retain `product_id` as the nullable
  provider-scoped product handle and update H-E-B manifest/connector
  documentation with the explicit no-global-ID/no-catalog-crawl limit. If the
  response also lacks stable item data, document the evidence-backed
  stable-DOM conclusion rather than guessing a GraphQL client. 3.3 and 3.4 are
  mutually exclusive — the evidenced contract selects exactly one at
  implementation time; no code path implements both.
- [ ] 3.5 Add the selected branch's fixture tests: for Branch A, valid/
  invalid/absent/per-line-conflicting GTIN values (each normalizing to `null`
  with diagnostics except the valid case); for Branch B, a test asserting
  `gtin` is absent from the schema/manifest/emitted-record shape entirely and
  `product_id` is preserved. No test or code may infer a GTIN, crawl a
  product page, or call an external matcher.

## 4. Coverage and bounded recovery

- [x] 4.1 Change the `maxPage` contract so structured `pages[]`/`page` from
  `__NEXT_DATA__` (`props.pageProps.pages`, `props.pageProps.page`) is the
  primary resolution source — `maxPage` is the maximum `?page=N` found in
  `pages[]` when present and parseable — and the existing DOM `parseMaxPage`
  scrape is used only as a fallback when structured pagination metadata is
  absent or unparseable on that page. The resolver SHALL return one of: a
  resolved `maxPage` (including a genuine single-page `maxPage: 1`,
  affirmatively signaled by `pages: [{to:"?page=1"}]`/`page: 1` or an
  equivalent DOM signal) or an explicit absent/contradictory signal distinct
  from any numeric value — never silently coerced to `1`. Replace
  `pageNum > 1` in `classifyEmptyListPage` with this `maxPage`-bounded
  completion: successfully parsing every list page from page 1 through the
  resolved `maxPage` is normal completion. Do not add a "no more orders"
  sentinel-copy requirement and do not require a speculative `maxPage + 1`
  request or a live-captured empty-terminal-page fixture.
- [x] 4.2 Make every empty page at or before `maxPage` an error: emit
  diagnostic `SKIP_RESULT` evidence and fail closed without advancing the
  cursor or reporting history complete. Make an absent/contradictory `maxPage`
  resolution (from either the structured or DOM layer, per 4.1) fail closed
  the same way rather than silently defaulting to a single page. Add
  regressions for: honest `maxPage` completion from structured `pages[]`,
  honest `maxPage` completion from DOM fallback when structured metadata is
  absent, a genuine single-page run correctly resolved as `maxPage: 1` (not
  conflated with absent metadata), empty page before `maxPage`, missing
  pagination metadata at both layers, contradictory pagination metadata,
  selector drift, Incapsula, login/challenge, and failed navigation; only
  honest `maxPage` completion may stop pagination without an error/
  diagnostic.
- [x] 4.3 Read the runtime's trigger-kind/automation-mode metadata (the same
  primitive `PDPP_RUN_TRIGGER_KIND` the ChatGPT connector reads) to
  distinguish an owner-started manual run from an unattended run before any
  interactive repair decision.
- [x] 4.4 Unattended-run path: on the first detail failure classified as
  session loss, Incapsula block, or challenge, do NOT open generic browser
  assistance. Latch `sessionRepairRequired` immediately and emit existing
  `owner_repair_required` detail-gap evidence for the affected and remaining
  details without interaction.
- [x] 4.5 Owner-started-manual-run path: implement one shared run-scoped
  `manualAction` attempt through existing generic browser assistance,
  `probeHebSession` re-probe, bounded polite delay, and one retry of the
  affected detail. Share and latch this attempt's state across detail-gap
  recovery and forward scanning so the two paths cannot each spend an
  independent attempt. After failed/consumed repair or a second challenge,
  emit existing `owner_repair_required` detail-gap evidence and defer
  remaining details without further browser attempts.
- [x] 4.6 Add deterministic tests for: unattended run — zero interaction,
  immediate latch, correct deferred-gap evidence; owner-started run — repair
  success, failed re-probe, retry failure, second challenge, old-gap/forward
  shared budget, coverage counts; and, for both paths, no owner credential
  persistence and no connector-specific UI branch.

## 5. Status, manifest, and verification

- [x] 5.1 Parse `status`/`status_code` from the values actually observed in
  live structured source evidence. Keep the schema an honest bounded/open
  string reflecting observed values; declare a closed enum only if a
  source-provided schema (not observed account history alone) proves the
  domain is closed. Do not claim or implement a full/closed order-status
  value set from one account's history. `group_by[status]` correctness
  follows from honest sourcing, not from enum closure.
- [x] 5.2 Update manifest version/copy, views, schema, role, and query
  assertions for every additive field and the selected identity branch;
  retain all migration compatibility documented in `design.md`.
- [x] 5.3 Run focused H-E-B parser/schema/manifest/integration/auto-login and
  fixture-capture tests, then package typecheck/check/test, manifest-honesty
  and coverage/stream-health tests. Inspect the actual diff and read every
  touched file. (`pnpm stream-health:audit` itself requires a live instance —
  out of scope this pass, see 5.4.)
- [ ] 5.4 Run the owner-only live end-to-end acceptance and keep its scope
  honest about what it live-proves versus what deterministic tests already
  prove: (a) live-attended — walk all source-advertised order-list pages
  including honest `maxPage` completion, verify the structured orders lane,
  verify the restricted order-item discovery result (named-field branch
  decision), verify one owner-started bounded repair only where it occurs
  naturally during the walk (never deliberately induce a challenge to trigger
  it), and run `pnpm stream-health:audit` against the live instance; (b)
  deterministic-only — empty-page-before-`maxPage` fail-closed, missing/
  contradictory pagination metadata, discovery-ambiguity fail-closed,
  unattended-run zero-interaction latch, and owner-started-run repair-failure
  latch are proven by the tests in sections 1-4, not by live reproduction. Do
  not call the connector ideal unless all six stop-condition items in
  `design.md` are evidenced, each attributed to (a) or (b) per stop-condition
  item 6.
- [x] 5.5 Before closeout, grep all touched files for stale `pageNum > 1`,
  old terminal-inference comments, product-ID-as-GTIN claims, and obsolete
  latch-only (non-trigger-gated) recovery wording; record residuals honestly.
  (Clean — no stale residuals found; see final report for the exact grep
  output.)

## 6. OpenSpec validation

- [x] 6.1 Run `openspec validate complete-heb-structured-collection --strict`.
- [x] 6.2 Run `openspec validate --all --strict`.
