## ADDED Requirements

### Requirement: The H-E-B connector SHALL parse observed structured order-list source data before rendered-text fallbacks

The H-E-B connector SHALL parse a valid, source-owned `__NEXT_DATA__.props.pageProps.orders` structured payload at its boundary and prefer its valid per-order values over rendered-DOM text extraction. It SHALL retain the existing bounded rendered-DOM fallback only for a page or row where the structured payload is absent, malformed, or does not contain a trustworthy order row. The fallback SHALL NOT silently replace a known-valid structured row.

#### Scenario: H-E-B order list contains valid embedded Next.js data

- **WHEN** an H-E-B order-list page contains a parseable
  `__NEXT_DATA__.props.pageProps.orders` array with a valid order row
- **THEN** the H-E-B connector SHALL emit that order from the structured row
- **AND** it SHALL preserve existing order identity, cursor, and field
  compatibility while emitting only nullable additive direct-source fields

#### Scenario: H-E-B structured order data is missing or malformed

- **WHEN** an H-E-B order-list page has no usable `__NEXT_DATA__` payload or
  an individual row cannot be parsed into a trustworthy order
- **THEN** the H-E-B connector SHALL use its existing DOM extraction for that
  page or row
- **AND** it SHALL retain existing schema validation and diagnostic evidence
  rather than fabricate structured values

### Requirement: The H-E-B connector's authenticated order-item network discovery SHALL be opt-in, restricted to one navigation, and non-authoritative until evidenced

The H-E-B connector MAY discover the authenticated order-items GraphQL response through a dedicated, restricted discovery mode that is distinct from the runtime's general `PDPP_CAPTURE_FIXTURES=1` capture (which additionally enables DOM, screenshot, record, and Playwright trace capture, and whose trace can include unrelated network material). The dedicated mode SHALL attach a response observer only while one owner-selected order-detail navigation is active, SHALL detach it in a `finally` block regardless of outcome, SHALL filter candidate responses to the exact H-E-B GraphQL origin/path and the POST method, SHALL correlate the selected operation or request to that one navigation in memory only, SHALL NOT persist request headers, cookies, or request body, SHALL bound both candidate response count and response body size, and SHALL persist only an allowlisted metadata set plus the selected response body to the existing gitignored owner-only raw capture sink. Discovery SHALL NOT create a new provider API client or change collection behavior until the captured response contract is reviewed and fixture-tested. If more than one candidate response is observed for the navigation and the correct one cannot be determined from the allowlisted metadata, discovery SHALL fail without selecting a parser branch.

#### Scenario: Owner opts in to H-E-B order-item network discovery

- **WHEN** an owner explicitly enables the dedicated H-E-B order-item
  discovery mode for one order-detail navigation
- **THEN** the connector SHALL attach a response observer scoped to that
  navigation only, filtered to the H-E-B GraphQL origin/path and POST method
- **AND** it SHALL detach the observer in a `finally` block once the
  navigation resolves or fails
- **AND** it SHALL retain only the selected response's body and allowlisted
  safe metadata in the existing gitignored raw capture sink
- **AND** it SHALL NOT retain request headers, cookies, credentials, browser
  storage, or unrelated network traffic
- **AND** capture failure SHALL NOT fail, delay, or alter collection

#### Scenario: Discovery mode is not enabled

- **WHEN** the dedicated H-E-B order-item discovery mode is not explicitly
  enabled
- **THEN** H-E-B network discovery SHALL be a no-op
- **AND** no response body or new fixture artifact SHALL be retained
- **AND** enabling the runtime's general `PDPP_CAPTURE_FIXTURES=1` capture
  alone SHALL NOT enable H-E-B order-item response discovery

#### Scenario: Discovery observes an ambiguous candidate set

- **WHEN** more than one response matching the H-E-B GraphQL origin/path and
  POST filter is observed during the one selected navigation
- **AND** the allowlisted metadata does not disambiguate which response
  corresponds to the selected order-detail operation
- **THEN** discovery SHALL fail without persisting a selected response body
- **AND** it SHALL NOT select or advance a parser branch from the ambiguous
  candidates

### Requirement: The H-E-B connector's GTIN field SHALL be added only when a named line-associated GTIN/UPC/EAN field is evidenced, with deterministic normalization and connector-level provenance

Whether the H-E-B connector adds a `gtin` field to its schema, manifest, types, and emitted `order_items` records SHALL be decided once, deterministically, by whether the evidenced authenticated order-item response contains a named field directly associated with a purchase line whose semantics are GTIN, UPC, or EAN. If no such named field exists in the evidenced contract, `gtin` SHALL NOT be added to the schema, manifest, types, or emitted records, and no numeric provider identifier SHALL be treated as a GTIN candidate. If such a named field exists, the connector SHALL add a nullable `gtin: string | null` attribute normalized according to the evidenced field's actual semantics (its stated code system and digit length), not by treating every 8, 12, 13, or 14-digit "UPC"-labeled value as an equivalent representation. An absent, invalid, or per-line-conflicting value SHALL normalize to `null` and SHALL be accompanied by diagnostic evidence. The `gtin` field's source provenance SHALL be documented once at the connector/manifest contract level as `heb_order_items_graphql`; no additional unspecified per-record provenance tag SHALL be required.

#### Scenario: Evidenced response has no named GTIN/UPC/EAN field

- **WHEN** the evidenced authenticated H-E-B order-item response contains no
  field named or documented as a GTIN, UPC, or EAN directly associated with a
  purchase line
- **THEN** the connector SHALL NOT add a `gtin` field to its schema, manifest,
  types, or emitted `order_items` records
- **AND** no numeric provider identifier (including `product_id`) SHALL be
  treated as GTIN evidence

#### Scenario: Evidenced response has a named GTIN/UPC/EAN field

- **WHEN** the evidenced authenticated H-E-B order-item response contains a
  field named or documented as a GTIN, UPC, or EAN directly associated with a
  purchase line
- **THEN** the connector SHALL add a nullable `gtin: string | null` attribute
  normalized according to that field's evidenced code system and digit length
- **AND** an absent, invalid, or per-line-conflicting value SHALL normalize to
  `null` with diagnostic evidence
- **AND** the manifest/connector contract SHALL document the single
  connector-level `heb_order_items_graphql` source provenance for `gtin`
- **AND** `product_id` and the order-scoped line-item primary key SHALL remain
  unchanged

### Requirement: The H-E-B connector's list pagination SHALL treat successful parsing through the source-advertised maxPage as normal completion and fail closed on an unexpected empty page

The H-E-B connector SHALL treat successful parsing of every list page from page 1 through the source-advertised `maxPage` as normal completion of the forward walk. It SHALL NOT use `pageNum > 1` alone as terminal proof. An empty page encountered at or before the source-advertised `maxPage` SHALL fail closed with diagnostic evidence and SHALL NOT advance the orders cursor or report history complete. Pagination metadata that is missing or internally contradictory SHALL NOT silently default to a single-page result; the connector SHALL fail closed with diagnostic evidence instead.

#### Scenario: H-E-B forward walk completes through the advertised maxPage

- **WHEN** the H-E-B connector successfully parses every list page from page 1
  through the source-advertised `maxPage` with at least one order on each page
  that contains orders
- **THEN** the connector SHALL treat the walk as normally complete
- **AND** it SHALL NOT require a speculative request beyond `maxPage` to prove
  completeness

#### Scenario: An empty page occurs at or before the advertised maxPage

- **WHEN** an H-E-B list page at or before the source-advertised `maxPage`
  parses zero orders
- **THEN** the connector SHALL emit diagnostic failure/skip evidence and fail
  closed
- **AND** it SHALL NOT advance its cursor or report history complete

#### Scenario: Pagination metadata is missing or contradictory

- **WHEN** an H-E-B list page's pagination metadata is absent or internally
  contradictory (for example conflicting max-page signals)
- **THEN** the connector SHALL NOT default to treating the result as a
  single-page or completed walk
- **AND** it SHALL emit diagnostic failure evidence and fail closed

### Requirement: The H-E-B connector's mid-run source repair SHALL be manual-run-only for owner-started assistance and latch-only for unattended runs

The H-E-B connector SHALL use the run trigger-kind and automation-mode metadata the runtime provides to its child process to distinguish an owner-started manual run from an unattended run before attempting any mid-run interactive repair. On an unattended run, the connector SHALL NOT open manual browser assistance on an authenticated-session loss or source challenge; it SHALL latch `sessionRepairRequired` immediately and emit `owner_repair_required` deferred-coverage evidence for the affected and remaining detail work without interaction. On an owner-started manual run, the connector MAY spend at most one shared run-scoped `manualAction` attempt using the existing generic browser-assistance and `probeHebSession` primitives; on success it SHALL re-probe the session and retry only the affected detail once. The one-attempt budget SHALL be shared across pending-gap recovery and forward scanning so the two paths cannot each spend an independent attempt. After a consumed or failed attempt, or a second session/challenge failure in the same run, the connector SHALL latch and defer remaining detail work through existing `DETAIL_GAP`/`owner_repair_required` evidence without a further assistance or browser-retry attempt.

#### Scenario: Unattended run encounters a mid-run session loss or challenge

- **WHEN** an H-E-B run started under unattended/session-reuse automation
  mode detects an authenticated-session loss, Incapsula block, or challenge
  during detail collection
- **THEN** the connector SHALL NOT open the generic browser-assistance manual
  handoff
- **AND** it SHALL latch `sessionRepairRequired` and defer the affected and
  remaining detail work through `owner_repair_required` evidence without
  further interaction

#### Scenario: Owner-started manual run repairs successfully

- **WHEN** an H-E-B run started under owner-started manual automation mode
  detects the first authenticated-session loss, Incapsula block, or challenge
  during detail collection
- **AND** the owner completes the existing generic browser assistance and the
  H-E-B session re-probe (`probeHebSession`) succeeds
- **THEN** the connector SHALL wait its bounded polite delay and retry only
  the affected detail once
- **AND** it SHALL continue only if that retry succeeds

#### Scenario: Owner-started manual run's shared repair attempt is consumed or fails

- **WHEN** the one shared run-scoped `manualAction` attempt fails, its
  re-probe fails, the affected retry fails, or a second session/challenge
  failure occurs in the same run
- **THEN** the connector SHALL latch its repair state across pending-gap
  recovery and forward scanning
- **AND** it SHALL defer affected and remaining detail work through existing
  `DETAIL_GAP`/`owner_repair_required` evidence without another assistance or
  browser-retry attempt
