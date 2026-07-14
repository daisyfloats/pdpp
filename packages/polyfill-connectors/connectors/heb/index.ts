#!/usr/bin/env node
/**
 * PDPP H-E-B Connector (heb.com) — list-then-detail order scraper.
 *
 * Cloned in shape from connectors/amazon (index.ts orchestration / parsers.ts
 * pure DOM->struct / schemas.ts / types.ts). No live H-E-B session has driven
 * this collector — DOM selectors and free-text regexes are derived from
 * docs/research/heb-site-knowledge-2026-07-14.md (mined from a prior
 * open-source H-E-B connector's documented facts), NOT fixture-captured from
 * a real run. design-notes/heb-connector-manifest-design-2026-07-14.md's
 * "Live-verification checklist" lists what must be re-proven in Phase 2
 * before this connector is claimed proven end-to-end.
 *
 * H-E-B is fronted by Imperva Incapsula (confirmed). No auto-fill login flow
 * is implemented or known to exist for H-E-B accounts — sign-in is always a
 * headed manual handoff, matching the site-knowledge doc's documented
 * approach ("opens headed and has the user sign in manually").
 */

import pRetry from "p-retry";
import type { Page } from "playwright";
import { manualAction } from "../../src/browser-handoff.ts";
import {
  type BrowserCollectContext,
  buildDetailGap,
  emitDetailCoverage,
  type ProbeSessionArgs,
  politeDelay,
  runConnector,
} from "../../src/connector-runtime.ts";
import { type FingerprintCursor, openFingerprintCursor } from "../../src/fingerprint-cursor.ts";
import { isMainModule } from "../../src/is-main-module.ts";
import {
  buildOrderItemRecord,
  buildOrderRecord,
  diagnoseEmptyListPage,
  isIncapsulaBlocked,
  looksLoggedOut,
  parseMaxPage,
  parseOrderDate,
  parseOrderDetailDom,
  parseOrdersListDom,
} from "./parsers.ts";
import { listPageOrderShape, validateRecord } from "./schemas.ts";
import type { ListPageDiagnostics, ListPageOrder, OrderDetail } from "./types.ts";

const SESSION_COOKIE_RE = /session|hebuser|heb-session/;
const NAV_TIMEOUT_MS = 30_000;
const LIST_PAGE_WAIT_MS = 10_000;
// Site-knowledge doc "Politeness that worked": 1500-2500ms fixed waits after
// every navigation (client-hydrated pages; DOM not ready on `load`).
const HYDRATION_WAIT_MIN_MS = 1500;
const HYDRATION_WAIT_MAX_MS = 2500;
// 400-500ms between order-history list pages.
const LIST_PAGE_POLITE_DELAY_MS = 450;
const MAX_LIST_PAGES = 50;
// Bounded per-run detail budget (design doc "Collector plan" §3): blast-radius
// stop, not an attempt at exhaustive backfill in one run.
const MAX_DETAIL_ATTEMPTS_PER_RUN = 100;
// ~60 days overlap re-scans recently-seen orders to catch status transitions
// (design doc "Collector plan" §4).
const CHECKPOINT_OVERLAP_DAYS = 60;
const MS_PER_DAY = 86_400_000;

async function hydrationWait(): Promise<void> {
  const jitter = HYDRATION_WAIT_MIN_MS + Math.random() * (HYDRATION_WAIT_MAX_MS - HYDRATION_WAIT_MIN_MS);
  await politeDelay(jitter);
}

// ─── Session probes ───────────────────────────────────────────────────────
// design-notes/heb-connector-manifest-design-2026-07-14.md "Collector plan" §1:
// keep the cheap cookie probe; add a deep probe navigating to your-orders and
// checking landed URL + a visible password form (URL alone is not trusted).

async function deepSessionCheck(page: Page): Promise<boolean> {
  await page
    .goto("https://www.heb.com/my-account/your-orders", {
      waitUntil: "domcontentloaded",
      timeout: NAV_TIMEOUT_MS,
    })
    .catch((): undefined => undefined);
  await hydrationWait();
  const html = await page.content().catch((): string => "");
  if (!html) {
    return false;
  }
  return !looksLoggedOut(page.url(), html);
}

type DetailFailureKind =
  | "deferred_budget"
  | "navigation_failed_non_retryable"
  | "navigation_retry_exhausted"
  | "parse_missing"
  | "session_repair_required";

export type HebDetailGapReason = "retry_exhausted" | "temporary_unavailable";

/**
 * Connector-neutral recovery class for one H-E-B detail-attempt outcome.
 * Mirrors connectors/amazon/index.ts's AmazonRecoveryClass shape (design doc:
 * "Copy Amazon's exhaustive DetailFailureKind -> RecoveryClass switch shape").
 */
export type HebRecoveryClass =
  | "run_cap_deferred"
  | "transient_no_progress"
  | "owner_repair_required"
  | "connector_defect";

/** Compile-time-exhaustive guard: a switch that reaches this branch has an
 *  unhandled DetailFailureKind, which is a type error at the call site (the
 *  `never` parameter cannot accept a real value), not a silent runtime
 *  fallback. */
function assertNever(kind: never): never {
  throw new Error(`unhandled DetailFailureKind: ${String(kind)}`);
}

export function reasonForDetailFailure(kind: DetailFailureKind): HebDetailGapReason {
  switch (kind) {
    case "navigation_retry_exhausted":
    case "deferred_budget":
      return "retry_exhausted";
    case "parse_missing":
    case "session_repair_required":
    case "navigation_failed_non_retryable":
      return "temporary_unavailable";
    default:
      return assertNever(kind);
  }
}

export function classifyHebDetailFailure(kind: DetailFailureKind): HebRecoveryClass {
  switch (kind) {
    case "deferred_budget":
      return "run_cap_deferred";
    case "session_repair_required":
      return "owner_repair_required";
    case "navigation_retry_exhausted":
    case "parse_missing":
      return "transient_no_progress";
    case "navigation_failed_non_retryable":
      return "connector_defect";
    default:
      return assertNever(kind);
  }
}

export type DetailFetchResult =
  | { detail: OrderDetail; status: "hydrated" }
  | { failureKind: DetailFailureKind; reason: HebDetailGapReason; status: "deferred" }
  | { failureKind: DetailFailureKind; reason: HebDetailGapReason; status: "failed" };

const SIGNIN_URL_RE = /\/(sign-in|login|challenge|checkpoint)/i;
// Amazon's navigation-retry shape (connectors/amazon/index.ts): retry only
// transient transport failures (timeout, connection reset, 5xx). A
// challenge/session failure (Incapsula block, sign-in redirect, password
// form) is not a transport failure and must not consume the retry budget —
// it is classified as session_repair_required instead, below.
const RETRYABLE_ERROR_RE = /timeout|ECONN|ETIMEDOUT|net::|5\d\d/i;
const DETAIL_RETRY_COUNT = 2;
const DETAIL_RETRY_MIN_TIMEOUT_MS = 1500;
const DETAIL_RETRY_FACTOR = 2;

async function navigateToOrderDetail(page: Page, url: string): Promise<void> {
  await pRetry(
    async (): Promise<void> => {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS });
    },
    {
      retries: DETAIL_RETRY_COUNT,
      minTimeout: DETAIL_RETRY_MIN_TIMEOUT_MS,
      factor: DETAIL_RETRY_FACTOR,
      shouldRetry: ({ error }): boolean => RETRYABLE_ERROR_RE.test(error.message),
    }
  );
}

export async function fetchOrderDetail(page: Page, orderId: string): Promise<DetailFetchResult> {
  const url = `https://www.heb.com/my-account/order-history/${orderId}`;
  try {
    await navigateToOrderDetail(page, url);
  } catch (err) {
    // pRetry's shouldRetry gate (RETRYABLE_ERROR_RE) only lets transient
    // transport errors consume the retry budget — a non-retryable error
    // (e.g. "page closed", ERR_ABORTED) reaches here after exactly one
    // attempt. That is a distinct failure from genuinely exhausting the
    // retry budget on a transient error, so it must not be reported as
    // navigation_retry_exhausted (a false reason that also routes it into
    // the retryable pending-gap class).
    const message = err instanceof Error ? err.message : String(err);
    const failureKind: DetailFailureKind = RETRYABLE_ERROR_RE.test(message)
      ? "navigation_retry_exhausted"
      : "navigation_failed_non_retryable";
    return {
      failureKind,
      reason: reasonForDetailFailure(failureKind),
      status: "failed",
    };
  }
  await hydrationWait();

  const landedUrl = page.url();
  const html = await page.content().catch((): string => "");
  // Same looksLoggedOut() helper the deep probe uses (URL AND password-form
  // check) — not just the URL pattern — so a login form served at the
  // original order URL (not just a redirect to a sign-in path) is also
  // recognized as a dead session instead of falling through to parse_missing.
  if (SIGNIN_URL_RE.test(landedUrl) || (html && looksLoggedOut(landedUrl, html))) {
    return {
      failureKind: "session_repair_required",
      reason: reasonForDetailFailure("session_repair_required"),
      status: "failed",
    };
  }

  if (!html || isIncapsulaBlocked(html)) {
    return {
      failureKind: "session_repair_required",
      reason: reasonForDetailFailure("session_repair_required"),
      status: "failed",
    };
  }

  const detail = parseOrderDetailDom(html);
  if (!detail) {
    return {
      failureKind: "parse_missing",
      reason: reasonForDetailFailure("parse_missing"),
      status: "failed",
    };
  }
  return { detail, status: "hydrated" };
}

// ─── List-page extraction with shape-check ────────────────────────────────

async function extractAndShapeCheckOrders(html: string, emit: BrowserCollectContext["emit"]): Promise<ListPageOrder[]> {
  if (!html) {
    return [];
  }
  const rawOrders = parseOrdersListDom(html);
  const orders: ListPageOrder[] = [];
  for (const r of rawOrders) {
    const parsed = listPageOrderShape.safeParse(r);
    if (parsed.success) {
      orders.push(parsed.data as ListPageOrder);
    } else {
      await emit({
        type: "SKIP_RESULT",
        stream: "orders",
        reason: "list_page_shape_check_failed",
        message: `list card ${r.orderId}: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
        diagnostics: { card: r, issues: parsed.error.issues },
      });
    }
  }
  return orders;
}

type EmptyListPageAction = "abort" | "terminal";
interface EmptyListPageClassification {
  action: EmptyListPageAction;
  reason: string;
}

/**
 * Classify a zero-order list page: distinguish a genuine end-of-list from
 * selector drift or an Incapsula block. Pure so the branch is unit-testable
 * without driving the browser.
 *
 * PHASE-2 / LIVE-VERIFICATION (review report S3): `pageNum > 1` alone is
 * treated as proof of a legitimate terminal page. This cannot distinguish a
 * real last page from a selector-class rename that leaves normal page chrome
 * (so `order_cards === 0` and `any_card === 0` even though real order rows are
 * present). Needs a live-captured positive "no more orders" terminal marker
 * (mirroring Amazon's AMAZON_NO_ORDERS_TEXT_PATTERN) before page-number alone
 * can be trusted as source exhaustion.
 */
export function classifyEmptyListPage(diag: ListPageDiagnostics, pageNum: number): EmptyListPageClassification {
  if (diag.incapsula_block || diag.password_form) {
    return { action: "abort", reason: "source_auth_or_challenge" };
  }
  if (diag.order_cards === 0 && diag.any_card > 0) {
    return { action: "abort", reason: "selector_drift" };
  }
  if (pageNum > 1) {
    return { action: "terminal", reason: "pagination_exhausted" };
  }
  return { action: "abort", reason: "empty_first_page_without_terminal_signal" };
}

async function reportEmptyPageDiagnostics(
  page: Page,
  pageNum: number,
  emit: BrowserCollectContext["emit"]
): Promise<EmptyListPageClassification> {
  const html = await page.content().catch((): string => "");
  const diag = diagnoseEmptyListPage(html, page.url());
  const classification = classifyEmptyListPage(diag, pageNum);
  if (classification.action === "terminal") {
    return classification;
  }
  await emit({
    type: "SKIP_RESULT",
    stream: "orders",
    reason: classification.reason,
    message: `H-E-B list page ${pageNum}: empty page is not a proven terminal page (${classification.reason}).`,
    diagnostics: diag,
  });
  return classification;
}

// ─── Coverage accounting (order_items detail hydration) ───────────────────

export interface OrderItemsCoverage {
  gap: string[];
  hydrated: string[];
  optionalSkip: string[];
  required: string[];
}

export function newOrderItemsCoverage(): OrderItemsCoverage {
  return { gap: [], hydrated: [], optionalSkip: [], required: [] };
}

/**
 * The detail-hydration outcome for one considered order.
 *  - `hydrated` — the detail page fetched and parsed.
 *  - `gap`      — the detail fetch was attempted but degraded.
 *  - `skipped`  — the order was never enumerable for detail hydration by an
 *                 explicit policy reason (currently: its list-page order date
 *                 did not parse, so it never reaches the detail lane). This is
 *                 still recorded in `required` — the order WAS enumerated by
 *                 the parent list scan — so it never silently vanishes from
 *                 the coverage denominator (mirrors Amazon's
 *                 classifyDetailOutcome `optional_skip` accounting).
 */
export type DetailOutcome = "hydrated" | "gap" | "skipped";

export function recordDetailOutcome(coverage: OrderItemsCoverage, orderId: string, outcome: DetailOutcome): void {
  coverage.required.push(orderId);
  if (outcome === "hydrated") {
    coverage.hydrated.push(orderId);
  } else if (outcome === "gap") {
    coverage.gap.push(orderId);
  } else {
    coverage.optionalSkip.push(orderId);
  }
}

function buildHebDetailGap(
  orderId: string,
  reason: HebDetailGapReason,
  failureKind: DetailFailureKind,
  orderDate?: string | undefined
) {
  return buildDetailGap({
    stream: "order_items",
    parentStream: "orders",
    recordKey: orderId,
    reason,
    locator: { kind: "heb.order_detail", order_id: orderId, ...(orderDate ? { order_date: orderDate } : {}) },
    error: { class: classifyHebDetailFailure(failureKind) },
  });
}

export interface RunFlags {
  detailAttempts: number;
  sessionRepairRequired: boolean;
}

export interface EmitDeps {
  emit: BrowserCollectContext["emit"];
  emitRecord: BrowserCollectContext["emitRecord"];
  emittedAt: string;
  orderItemsCoverage: OrderItemsCoverage | undefined;
  ordersFingerprintCursor: FingerprintCursor | undefined;
  progress: BrowserCollectContext["progress"];
  wantsItems: boolean;
  wantsOrders: boolean;
}

/**
 * PHASE-2 / LIVE-VERIFICATION (review report P1 "Incapsula mid-run headed
 * handoff"): once `sessionRepairRequired` latches (Incapsula block, sign-in
 * redirect, or a password-form response mid-run), every remaining detail
 * attempt this run defers as `owner_repair_required` without touching the
 * browser again — a blast-radius stop, not a within-run recovery. The design
 * doc's fuller contract (one headed manual handoff + re-probe + jittered
 * retry of the affected order, THEN fall back to blast-radius deferral only
 * if repair fails) is NOT implemented here. This deferral-only posture is an
 * ACCEPTABLE Phase-1 behavior (it avoids hammering a dead/blocked session
 * once per remaining order) but is a strictly smaller recovery surface than
 * the design intends; implementing the headed mid-run handoff needs a live
 * H-E-B session to prove the re-probe/backoff timing.
 */
export function resolveOrderDetail(page: Page, flags: RunFlags, orderId: string): Promise<DetailFetchResult> {
  if (flags.sessionRepairRequired) {
    return Promise.resolve({
      failureKind: "session_repair_required",
      reason: reasonForDetailFailure("session_repair_required"),
      status: "deferred",
    });
  }
  if (flags.detailAttempts >= MAX_DETAIL_ATTEMPTS_PER_RUN) {
    return Promise.resolve({
      failureKind: "deferred_budget",
      reason: reasonForDetailFailure("deferred_budget"),
      status: "deferred",
    });
  }
  flags.detailAttempts++;
  return fetchOrderDetail(page, orderId);
}

// ─── Old-gap recovery (drains pending order_items detail gaps) ────────────
// Mirrors connectors/amazon/index.ts's recoverPendingOrderItemDetailGaps*
// shape (design doc "Collector plan" §3: "recovery pass drains old gaps
// before new forward scanning").

function readRecoverableHebOrderDetailGap(
  gap: BrowserCollectContext["detailGaps"][number]
): { gapId: string; orderDate: string | undefined; orderId: string; recordKey: string | number } | null {
  if (gap.stream !== "order_items" || gap.status !== "pending") {
    return null;
  }
  const locator = gap.detail_locator;
  if (!locator || locator.kind !== "heb.order_detail") {
    return null;
  }
  const orderId = locator.order_id;
  if (typeof orderId !== "string" || orderId.length === 0) {
    return null;
  }
  const orderDate =
    typeof locator.order_date === "string" && locator.order_date.length > 0 ? locator.order_date : undefined;
  return { gapId: gap.gap_id, orderDate, orderId, recordKey: gap.record_key ?? orderId };
}

export interface HebDetailRecoveryDeps {
  detailGaps: readonly BrowserCollectContext["detailGaps"][number][];
  emit: BrowserCollectContext["emit"];
  emitRecord: BrowserCollectContext["emitRecord"];
  emittedAt: string;
  requestDetailGapPage?: BrowserCollectContext["requestDetailGapPage"] | undefined;
}

async function recoverPendingOrderItemDetailGapPage(
  page: Page,
  deps: HebDetailRecoveryDeps,
  flags: RunFlags,
  gaps: readonly BrowserCollectContext["detailGaps"][number][]
): Promise<{ recovered: number; reDeferred: number; skipped: number }> {
  let recovered = 0;
  let reDeferred = 0;
  let skipped = 0;
  for (const gap of gaps) {
    const locator = readRecoverableHebOrderDetailGap(gap);
    if (!locator) {
      if (gap.stream === "order_items" && gap.status === "pending") {
        skipped++;
      }
      continue;
    }
    const result = await resolveOrderDetail(page, flags, locator.orderId);
    if (result.status === "hydrated") {
      if (!locator.orderDate) {
        // A legacy/pre-fix gap carries no trustworthy order_date in its
        // locator (order_items.order_date is a required, non-null schema
        // field, so we cannot emit an item record here without inventing
        // one). Retain the pending gap unchanged rather than fabricate the
        // current run date as the owner-visible purchase date — a future
        // run whose gap does carry a real date will recover it properly.
        await deps.emit(
          buildHebDetailGap(locator.orderId, "temporary_unavailable", "parse_missing", locator.orderDate)
        );
        reDeferred++;
        continue;
      }
      for (const [itemIndex, item] of result.detail.items.entries()) {
        await deps.emitRecord(
          "order_items",
          buildOrderItemRecord(locator.orderId, locator.orderDate, item, itemIndex, deps.emittedAt)
        );
      }
      await deps.emit({
        type: "DETAIL_GAP_RECOVERED",
        reference_only: true,
        gap_id: locator.gapId,
        stream: "order_items",
        record_key: locator.recordKey,
      });
      recovered++;
      continue;
    }
    if (result.status === "failed" && result.failureKind === "session_repair_required") {
      flags.sessionRepairRequired = true;
    }
    await deps.emit(buildHebDetailGap(locator.orderId, result.reason, result.failureKind, locator.orderDate));
    reDeferred++;
  }
  return { recovered, reDeferred, skipped };
}

export async function recoverPendingOrderItemDetailGaps(
  page: Page,
  deps: HebDetailRecoveryDeps,
  flags: RunFlags
): Promise<{ recovered: number; stoppedWithPending: boolean }> {
  let recovered = 0;
  let gaps = deps.detailGaps;
  while (gaps.length > 0) {
    const result = await recoverPendingOrderItemDetailGapPage(page, deps, flags, gaps);
    recovered += result.recovered;
    if (!deps.requestDetailGapPage) {
      return { recovered, stoppedWithPending: result.reDeferred + result.skipped > 0 };
    }
    if (result.recovered === 0 && result.reDeferred + result.skipped > 0) {
      return { recovered, stoppedWithPending: true };
    }
    gaps = await deps.requestDetailGapPage({ streams: ["order_items"] });
  }
  return { recovered, stoppedWithPending: false };
}

export async function recoverPendingOrderItemDetailGapsBeforeForwardRun(
  page: Page,
  deps: HebDetailRecoveryDeps,
  flags: RunFlags,
  options: { recoveryOnly?: boolean; wantsItems: boolean }
): Promise<{ recovered: number; stoppedWithPending: boolean; suppressForward: boolean }> {
  if (!options.wantsItems) {
    return { recovered: 0, stoppedWithPending: false, suppressForward: options.recoveryOnly === true };
  }
  const recovery = await recoverPendingOrderItemDetailGaps(page, deps, flags);
  const detailBudgetExhausted = flags.detailAttempts >= MAX_DETAIL_ATTEMPTS_PER_RUN;
  return {
    ...recovery,
    suppressForward: options.recoveryOnly === true || detailBudgetExhausted,
  };
}

/** Emit the order record + per-item detail records for a single list-page order. */
async function emitOrderAndItems(
  deps: EmitDeps,
  listOrder: ListPageOrder,
  detail: OrderDetail | null,
  orderDate: string
): Promise<void> {
  if (deps.wantsOrders) {
    const orderRecord = buildOrderRecord(listOrder, orderDate, deps.emittedAt);
    if (!deps.ordersFingerprintCursor || deps.ordersFingerprintCursor.shouldEmit(orderRecord)) {
      await deps.emitRecord("orders", orderRecord);
    }
  }
  if (deps.wantsItems && detail) {
    for (const [itemIndex, item] of detail.items.entries()) {
      await deps.emitRecord(
        "order_items",
        buildOrderItemRecord(listOrder.orderId, orderDate, item, itemIndex, deps.emittedAt)
      );
    }
  }
}

/** Process one list-page order: fetch detail (if in scope), account for
 *  coverage, emit gaps, and emit the order + item records. */
export async function processListOrder(
  page: Page,
  deps: EmitDeps,
  flags: RunFlags,
  listOrder: ListPageOrder
): Promise<void> {
  const orderDate = parseOrderDate(listOrder.orderDateRaw);
  if (!orderDate) {
    await deps.emit({
      type: "SKIP_RESULT",
      stream: "orders",
      reason: "unparseable_order_date",
      message: `Order ${listOrder.orderId}: order date "${listOrder.orderDateRaw ?? ""}" did not parse.`,
      diagnostics: { order_id: listOrder.orderId },
    });
    // The order was enumerated by the parent list scan, so it must still be
    // classified — an unparseable date never reaches the detail lane, but it
    // must not vanish from the required/coverage denominator (design doc:
    // every order classifies hydrated | gap | skipped).
    if (deps.orderItemsCoverage) {
      recordDetailOutcome(deps.orderItemsCoverage, listOrder.orderId, "skipped");
    }
    return;
  }

  let detail: OrderDetail | null = null;
  if (deps.wantsItems) {
    const result = await resolveOrderDetail(page, flags, listOrder.orderId);
    if (result.status === "hydrated") {
      detail = result.detail;
    } else if (result.status === "failed" && result.failureKind === "session_repair_required") {
      flags.sessionRepairRequired = true;
    }
    if (deps.orderItemsCoverage) {
      const outcome: DetailOutcome = result.status === "hydrated" ? "hydrated" : "gap";
      recordDetailOutcome(deps.orderItemsCoverage, listOrder.orderId, outcome);
      if (outcome === "gap" && result.status !== "hydrated") {
        await deps.emit(buildHebDetailGap(listOrder.orderId, result.reason, result.failureKind, orderDate));
      }
    }
  }

  await emitOrderAndItems(deps, listOrder, detail, orderDate);
}

/**
 * Walk the order-history list pages newest-first, processing every order and
 * tracking the newest order_date seen. Stops on a legitimate terminal page,
 * once a full page is entirely older than the resume boundary, or once the
 * source's own pagination max is exhausted. Returns the newest order_date
 * observed this run (or null if none).
 */
export async function runForwardScan(
  page: Page,
  deps: EmitDeps,
  flags: RunFlags,
  boundary: string | null
): Promise<string | null> {
  let newestOrderDate: string | null = null;
  let pageNum = 1;
  // Run-scoped dedup: parseOrdersListDom already dedupes within one page, but
  // a pagination-boundary repeat (the last order on page N reappearing as the
  // first order on page N+1) would otherwise be processed twice — double
  // list/item records and two DETAIL_GAPs for one logical order (S5).
  const seenOrderIds = new Set<string>();
  while (pageNum <= MAX_LIST_PAGES) {
    const listPage = await loadListPage(page, pageNum, deps.emit);
    if (listPage === "terminal") {
      break;
    }
    // Pagination max is captured from THIS page's own HTML inside
    // loadListPage(), before the per-order loop below can navigate the
    // shared page to any order-detail URL (fix for the item-enriched scan
    // silently truncating after page 1: detail HTML has no pagination nav).
    const { maxPage, orders } = listPage;

    await deps.progress(`H-E-B list page ${pageNum}: found ${orders.length} orders`, { stream: "orders" });

    const pageOrderDates: (string | null)[] = [];
    for (const listOrder of orders) {
      const orderDate = parseOrderDate(listOrder.orderDateRaw);
      // The boundary/pagination-stop decision considers every order date on
      // the page, repeats included — only the actual processing (which emits
      // records/gaps) is deduped below.
      pageOrderDates.push(orderDate);
      if (orderDate && (!newestOrderDate || orderDate > newestOrderDate)) {
        newestOrderDate = orderDate;
      }
      if (seenOrderIds.has(listOrder.orderId)) {
        continue;
      }
      seenOrderIds.add(listOrder.orderId);
      await processListOrder(page, deps, flags, listOrder);
    }

    if (shouldStopPaginating(pageOrderDates, boundary)) {
      await deps.progress(`H-E-B list page ${pageNum}: full page older than checkpoint boundary; stopping`, {
        stream: "orders",
      });
      break;
    }

    pageNum++;
    if (pageNum > maxPage) {
      break;
    }
    await politeDelay(LIST_PAGE_POLITE_DELAY_MS);
  }
  return newestOrderDate;
}

interface LoadedListPage {
  maxPage: number;
  orders: ListPageOrder[];
}

/** Navigate to and extract one order-history list page. Returns "terminal"
 *  when the page is a legitimate end-of-list (caller should stop paginating);
 *  throws on a non-terminal empty page (selector drift / auth challenge), and
 *  also throws — never "terminal" — when the page came up empty AFTER the
 *  list-page `goto()` itself failed (nav timeout/abort/page-closed): a failed
 *  navigation leaves the shared page on whatever HTML it last had (e.g. the
 *  prior order's detail page), which reads as zero order cards and would
 *  otherwise be misclassified as legitimate end-of-history (review3 P1).
 *
 *  `maxPage` is parsed from THIS list page's own HTML before returning — the
 *  caller must not re-read `page.content()` for pagination after this call,
 *  because item-enriched scans (`wantsItems`) navigate the shared Playwright
 *  page to order-detail URLs while processing this page's orders, which
 *  overwrites `page.content()` with detail HTML that has no pagination nav. */
async function loadListPage(
  page: Page,
  pageNum: number,
  emit: BrowserCollectContext["emit"]
): Promise<LoadedListPage | "terminal"> {
  const url = `https://www.heb.com/my-account/your-orders?page=${pageNum}`;
  const navError = await page
    .goto(url, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS })
    .then((): undefined => undefined)
    .catch((e: unknown): unknown => e);
  await hydrationWait();
  await page
    .waitForSelector('a[href*="/my-account/order-history/HEB"]', {
      timeout: LIST_PAGE_WAIT_MS,
      state: "attached",
    })
    .catch((): undefined => undefined);

  const html = await page.content().catch((): string => "");
  const orders = await extractAndShapeCheckOrders(html, emit);
  if (orders.length > 0) {
    return { maxPage: parseMaxPage(html), orders };
  }
  if (navError) {
    const message = navError instanceof Error ? navError.message : String(navError);
    await emit({
      type: "SKIP_RESULT",
      stream: "orders",
      reason: "list_page_navigation_failed",
      message: `H-E-B list page ${pageNum}: goto() failed (${message}) and the page then had no order cards; refusing to treat this as end-of-history.`,
      diagnostics: { navError: message },
    });
    throw new Error("heb_empty_list_page_navigation_failed");
  }
  const classification = await reportEmptyPageDiagnostics(page, pageNum, emit);
  if (classification.action === "terminal") {
    return "terminal";
  }
  throw new Error(`heb_empty_list_page_${classification.reason}`);
}

/** Build the next `orders` STATE cursor from this run's newest order_date
 *  (falling back to the prior checkpoint when no order was seen) and the
 *  fingerprint cursor, if any. */
function buildOrdersStateCursor(
  newestOrderDate: string | null,
  ordersState: OrdersStateShape,
  ordersFingerprintCursor: FingerprintCursor | undefined
): OrdersStateShape {
  const nextCheckpoint = newestOrderDate ?? ordersState.checkpoint;
  const cursor: OrdersStateShape = nextCheckpoint === undefined ? {} : { checkpoint: nextCheckpoint };
  if (ordersFingerprintCursor && ordersFingerprintCursor.size() > 0) {
    cursor.fingerprints = ordersFingerprintCursor.toState();
  }
  return cursor;
}

export async function emitOrderItemsCoverage(deps: EmitDeps, coverage: OrderItemsCoverage): Promise<void> {
  await emitDetailCoverage(deps, {
    stream: "order_items",
    stateStream: "orders",
    requiredKeys: coverage.required,
    hydratedKeys: coverage.hydrated,
    gapKeys: coverage.gap,
    optionalSkipKeys: coverage.optionalSkip,
    considered: coverage.required.length,
    covered: coverage.hydrated.length + coverage.optionalSkip.length,
  });
}

// ─── Checkpoint / incremental planning ─────────────────────────────────────

interface OrdersStateShape {
  checkpoint?: string;
  fingerprints?: Record<string, string>;
}

/**
 * H-E-B's order list is globally reverse-chronological (not year-partitioned
 * like Amazon). Given the prior run's checkpoint date, compute the resume
 * boundary: `checkpoint - overlap` so a re-scan crossing the boundary still
 * catches status transitions on recently-seen orders (design doc "Collector
 * plan" §4). Returns null (scan everything) when there is no prior checkpoint.
 */
export function resumeBoundary(priorCheckpoint: string | undefined): string | null {
  if (!priorCheckpoint) {
    return null;
  }
  const d = new Date(priorCheckpoint);
  if (Number.isNaN(d.getTime())) {
    return null;
  }
  return new Date(d.getTime() - CHECKPOINT_OVERLAP_DAYS * MS_PER_DAY).toISOString().slice(0, 10);
}

/**
 * Given the newest order_date seen so far and a run's per-page order dates,
 * decide whether the forward walk should keep paginating. Stops once every
 * order on a page is older than the resume boundary (a full page past the
 * boundary means the rest of history is already covered).
 */
export function shouldStopPaginating(pageOrderDates: readonly (string | null)[], boundary: string | null): boolean {
  if (!boundary || pageOrderDates.length === 0) {
    return false;
  }
  return pageOrderDates.every((d) => d !== null && d < boundary);
}

// ─── Main ──────────────────────────────────────────────────────────────────

if (isMainModule(import.meta.url)) {
  runConnector({
    name: "heb",
    validateRecord,
    // H-E-B is fronted by Incapsula, which fingerprints headless Chromium.
    // Persistent profile keeps cookies + TLS fingerprint warm across runs.
    browser: { profileName: "heb" },
    async probeSession({ context }: ProbeSessionArgs): Promise<boolean> {
      const cookies = await context.cookies("https://www.heb.com/");
      const hasSessionCookie = cookies.some((c) => SESSION_COOKIE_RE.test(c.name) && Boolean(c.value));
      if (!hasSessionCookie) {
        return false;
      }
      return true;
    },
    async ensureSession({ page, sendInteraction, capture, checkpoint }): Promise<void> {
      await checkpoint("heb-deep-session-check");
      const deepOk = await deepSessionCheck(page);
      if (deepOk) {
        return;
      }
      // No auto-fill login flow exists for H-E-B (site-knowledge doc: the
      // reference connector "never fills credentials"). Always a headed
      // manual handoff, then re-probe ground truth rather than trusting the
      // interaction response.
      await manualAction(
        {
          page,
          message: "Sign in to your H-E-B account, then continue.",
          reason: "login",
          ...(capture ? { capture } : {}),
        },
        sendInteraction
      );
      await checkpoint("heb-post-manual-action-recheck");
      const recheckOk = await deepSessionCheck(page);
      if (!recheckOk) {
        throw new Error("heb_session_required");
      }
    },
    async collect(ctx: BrowserCollectContext): Promise<void> {
      const { scope, state, emitRecord, emit, progress, emittedAt, page } = ctx;
      const requested = new Map((scope?.streams || []).map((s) => [s.name, s]));
      const wantsOrders = requested.has("orders");
      const wantsItems = requested.has("order_items");

      if (!(wantsOrders || wantsItems)) {
        return;
      }

      const ordersState = (state.orders ?? {}) as OrdersStateShape;
      const boundary = resumeBoundary(ordersState.checkpoint);

      const ordersFingerprintCursor = wantsOrders
        ? openFingerprintCursor(state.orders, { excludeFromFingerprint: ["fetched_at"] })
        : undefined;
      const orderItemsCoverage = wantsItems ? newOrderItemsCoverage() : undefined;

      const flags: RunFlags = { detailAttempts: 0, sessionRepairRequired: false };
      const deps: EmitDeps = {
        emit,
        emitRecord,
        emittedAt,
        orderItemsCoverage,
        ordersFingerprintCursor,
        progress,
        wantsItems,
        wantsOrders,
      };

      const gapRecovery = await recoverPendingOrderItemDetailGapsBeforeForwardRun(
        page,
        {
          detailGaps: ctx.detailGaps,
          emit,
          emitRecord,
          emittedAt,
          requestDetailGapPage: ctx.requestDetailGapPage,
        },
        flags,
        { recoveryOnly: ctx.recoveryOnly === true, wantsItems }
      );
      if (gapRecovery.stoppedWithPending) {
        await progress(
          "H-E-B order-item gap recovery stopped with pending gaps still queued; the next run will continue recovery"
        );
      }
      if (gapRecovery.suppressForward) {
        return;
      }

      await progress("H-E-B session verified; scanning order history");

      const newestOrderDate = await runForwardScan(page, deps, flags, boundary);

      if (wantsOrders) {
        const cursor = buildOrdersStateCursor(newestOrderDate, ordersState, ordersFingerprintCursor);
        await emit({ type: "STATE", stream: "orders", cursor });
      }

      if (orderItemsCoverage) {
        await emitOrderItemsCoverage(deps, orderItemsCoverage);
      }
    },
  });
}
