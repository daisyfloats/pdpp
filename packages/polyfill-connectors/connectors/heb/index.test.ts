/**
 * Integration tests for the H-E-B connector's collect()-layer helpers.
 *
 * These tests don't spin up a browser. They stub `Page`'s minimal surface
 * (goto/waitForSelector/content/url) and drive the real exported functions
 * from index.ts, using `makeRecordingEmit(validateRecord)` so every emitted
 * record runs through the connector's real zod schema.
 *
 * Written to close the review report's confirmed P1/P2 gaps that a fixture
 * or schema test alone cannot exercise:
 *   - malformed order dates still classify into detail coverage (#2)
 *   - old pending detail gaps are drained via the recovery API before any
 *     forward scan (#3)
 *   - a mid-run logout via a password-form response (not just a URL
 *     redirect) latches sessionRepairRequired (#4)
 *   - a transient detail-navigation failure retries before being reported
 *     exhausted (#5)
 *   - a pagination-boundary repeat is only processed once per run (#13)
 */

import assert from "node:assert/strict";
import test from "node:test";
import type { Page } from "playwright";
import type { BrowserCollectContext } from "../../src/connector-runtime.ts";
import type { EmittedMessage } from "../../src/connector-runtime-protocol.ts";
import { makeRecordingEmit } from "../../src/test-harness.ts";
import {
  classifyHebDetailFailure,
  type EmitDeps,
  emitOrderItemsCoverage,
  fetchOrderDetail,
  newOrderItemsCoverage,
  type OrderItemsCoverage,
  processListOrder,
  type RunFlags,
  reasonForDetailFailure,
  recordDetailOutcome,
  recoverPendingOrderItemDetailGaps,
  recoverPendingOrderItemDetailGapsBeforeForwardRun,
  runForwardScan,
} from "./index.ts";
import { validateRecord } from "./schemas.ts";
import type { ListPageOrder } from "./types.ts";

type DetailGap = Extract<EmittedMessage, { type: "DETAIL_GAP" }>;
type DetailGapRecovered = Extract<EmittedMessage, { type: "DETAIL_GAP_RECOVERED" }>;
type DetailCoverage = Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }>;

function findDetailGaps(messages: EmittedMessage[]): DetailGap[] {
  return messages.filter((m): m is DetailGap => m.type === "DETAIL_GAP");
}

function findDetailGapRecovered(messages: EmittedMessage[]): DetailGapRecovered[] {
  return messages.filter((m): m is DetailGapRecovered => m.type === "DETAIL_GAP_RECOVERED");
}

function findDetailCoverage(messages: EmittedMessage[]): DetailCoverage | undefined {
  return messages.find((m): m is DetailCoverage => m.type === "DETAIL_COVERAGE");
}

interface RecordingDeps {
  deps: EmitDeps;
  emitted: ReturnType<typeof makeRecordingEmit>["emitted"];
  protocolMessages: EmittedMessage[];
}

function makeRecordingDeps(overrides: Partial<EmitDeps> = {}): RecordingDeps {
  const harness = makeRecordingEmit(validateRecord);
  const deps: EmitDeps = {
    emit: harness.emit,
    emitRecord: harness.emitRecord,
    emittedAt: "2026-07-14T12:00:00.000Z",
    orderItemsCoverage: undefined,
    ordersFingerprintCursor: undefined,
    progress: (): Promise<void> => Promise.resolve(),
    wantsItems: true,
    wantsOrders: true,
    ...overrides,
  };
  return { deps, emitted: harness.emitted, protocolMessages: harness.protocolMessages };
}

function makeRunFlags(overrides: Partial<RunFlags> = {}): RunFlags {
  return { detailAttempts: 0, sessionRepairRequired: false, ...overrides };
}

function makeListOrder(overrides: Partial<ListPageOrder> = {}): ListPageOrder {
  return {
    orderId: "HEB1000000001",
    orderDateRaw: "July 14, 2026",
    fulfillmentMethod: "curbside",
    fulfillmentLocation: "H-E-B plus! Austin Mueller",
    status: "Delivered",
    total: "$42.00",
    itemCount: 3,
    ...overrides,
  };
}

const DETAIL_HTML = `<html><body><main><ul>
  <li data-qe-id="itemRow">
    <div><a tabindex="-1" aria-hidden="true" href="/product-detail/widget/500"><img alt="Widget"></a></div>
    <div>
      <a data-qe-id="itemRowDetailsName" href="/product-detail/widget/500">Widget</a>
      <span data-qe-id="checkoutItemPrice">$10.00</span>
      <span data-qe-id="orderItemQty">Qty: 1</span>
    </div>
  </li>
</ul></main></body></html>`;

const NO_DETAIL_HTML = "<html><body><main>no items here</main></body></html>";

const PASSWORD_FORM_HTML = `<html><body><main>
  <form><input type="password" name="password" /></form>
</main></body></html>`;

/** A minimal Page stub backing fetchOrderDetail/processListOrder: goto always
 *  resolves (or throws once per `throwsNTimes` to exercise the retry path),
 *  content()/url() return fixed values. Any other page access throws loudly. */
function makePageStub(opts: {
  content: string;
  goto?: (url: string) => void;
  throwsNTimes?: number;
  url?: string;
}): Page {
  let gotoCalls = 0;
  const url = opts.url ?? "https://www.heb.com/my-account/order-history/HEB1000000001";
  return new Proxy(
    {},
    {
      get(_target, prop): unknown {
        if (prop === "goto") {
          return (navUrl: string): Promise<null> => {
            gotoCalls++;
            opts.goto?.(navUrl);
            if (opts.throwsNTimes && gotoCalls <= opts.throwsNTimes) {
              return Promise.reject(new Error("net::ERR_CONNECTION_TIMED_OUT"));
            }
            return Promise.resolve(null);
          };
        }
        if (prop === "waitForSelector") {
          return (): Promise<null> => Promise.resolve(null);
        }
        if (prop === "content") {
          return (): Promise<string> => Promise.resolve(opts.content);
        }
        if (prop === "url") {
          return (): string => url;
        }
        throw new Error(`unexpected page.${String(prop)} in test stub`);
      },
    }
  ) as Page;
}

const NEVER_CALLED_PAGE = new Proxy(
  {},
  {
    get(): never {
      throw new Error("page must not be touched in this test");
    },
  }
) as Page;

// ─── #2: malformed order dates still classify into detail coverage ───────

test("processListOrder: a malformed order date records a 'skipped' coverage outcome, not silence", async () => {
  const coverage = newOrderItemsCoverage();
  const { deps, emitted, protocolMessages } = makeRecordingDeps({ orderItemsCoverage: coverage });
  const listOrder = makeListOrder({ orderDateRaw: "not a real date" });

  await processListOrder(NEVER_CALLED_PAGE, deps, makeRunFlags(), listOrder);

  assert.deepEqual(coverage.required, ["HEB1000000001"], "the order must still join the required denominator");
  assert.deepEqual(coverage.optionalSkip, ["HEB1000000001"]);
  assert.deepEqual(coverage.hydrated, []);
  assert.deepEqual(coverage.gap, [], "a date-parse failure is a policy skip, not a degraded gap");
  assert.equal(emitted.length, 0, "no order/item record can emit without a parsed order_date");
  assert.ok(
    protocolMessages.some((m) => m.type === "SKIP_RESULT" && m.reason === "unparseable_order_date"),
    "the existing SKIP_RESULT diagnostic must still fire"
  );
});

test("emitOrderItemsCoverage: a skipped order counts toward covered (it's a policy skip, not a gap)", async () => {
  const { deps, protocolMessages } = makeRecordingDeps();
  const coverage: OrderItemsCoverage = { required: ["a", "b"], hydrated: ["a"], gap: [], optionalSkip: ["b"] };
  await emitOrderItemsCoverage(deps, coverage);

  const msg = findDetailCoverage(protocolMessages);
  assert.ok(msg);
  assert.deepEqual(msg.required_keys, ["a", "b"]);
  assert.deepEqual(msg.optional_skip_keys, ["b"]);
  assert.equal(msg.considered, 2);
  assert.equal(msg.covered, 2, "hydrated + optional_skip both count as covered");
  assert.equal(msg.gap_keys, undefined);
});

// ─── #4: mid-run logout via password-form response (not just URL) ────────

test("fetchOrderDetail: a password-form response at a non-sign-in URL classifies session_repair_required", async () => {
  const page = makePageStub({ content: PASSWORD_FORM_HTML });
  const result = await fetchOrderDetail(page, "HEB1000000001");
  assert.equal(result.status, "failed");
  assert.equal(result.failureKind, "session_repair_required");
});

test("processListOrder: a password-form detail response latches sessionRepairRequired and prevents a second detail navigation", async () => {
  const coverage = newOrderItemsCoverage();
  const { deps, protocolMessages } = makeRecordingDeps({ orderItemsCoverage: coverage });
  const flags = makeRunFlags();
  const page = makePageStub({ content: PASSWORD_FORM_HTML });

  await processListOrder(page, deps, flags, makeListOrder({ orderId: "HEB1000000001" }));
  assert.equal(flags.sessionRepairRequired, true, "a password-form response latches the run into session repair");

  // The second order must NOT touch the browser at all — NEVER_CALLED_PAGE
  // throws on any access, proving the latch prevents a second navigation.
  await processListOrder(NEVER_CALLED_PAGE, deps, flags, makeListOrder({ orderId: "HEB1000000002" }));

  const gaps = findDetailGaps(protocolMessages);
  assert.equal(gaps.length, 2, "both orders still carry a durable pending gap");
  assert.deepEqual(
    gaps.map((g) => g.last_error?.class),
    ["owner_repair_required", "owner_repair_required"]
  );
});

// ─── #5: bounded retry before navigation_retry_exhausted ──────────────────

test("fetchOrderDetail: a single transient navigation failure retries and then succeeds (not immediately exhausted)", async () => {
  const page = makePageStub({ content: DETAIL_HTML, throwsNTimes: 1 });
  const result = await fetchOrderDetail(page, "HEB1000000001");
  assert.equal(result.status, "hydrated", "one transient failure must not be reported as exhausted");
});

test("fetchOrderDetail: navigation_retry_exhausted is only reported once the retry budget is actually exhausted", async () => {
  // throwsNTimes is larger than the retry budget (retries: 2 => 3 total
  // attempts), so every attempt fails and the budget is genuinely exhausted.
  const page = makePageStub({ content: DETAIL_HTML, throwsNTimes: 10 });
  const result = await fetchOrderDetail(page, "HEB1000000001");
  assert.equal(result.status, "failed");
  assert.equal(result.failureKind, "navigation_retry_exhausted");
});

test("fetchOrderDetail: a non-retryable navigation error (e.g. page closed) is not mislabeled navigation_retry_exhausted and makes exactly one attempt", async () => {
  let gotoCalls = 0;
  const page = new Proxy(
    {},
    {
      get(_target, prop): unknown {
        if (prop === "goto") {
          return (): Promise<null> => {
            gotoCalls++;
            return Promise.reject(new Error("page closed"));
          };
        }
        if (prop === "waitForSelector") {
          return (): Promise<null> => Promise.resolve(null);
        }
        if (prop === "content") {
          return (): Promise<string> => Promise.resolve(DETAIL_HTML);
        }
        if (prop === "url") {
          return (): string => "https://www.heb.com/my-account/order-history/HEB1000000001";
        }
        throw new Error(`unexpected page.${String(prop)} in non-retryable-error test stub`);
      },
    }
  ) as Page;

  const result = await fetchOrderDetail(page, "HEB1000000001");

  assert.equal(gotoCalls, 1, "a non-retryable error must not consume the retry budget");
  assert.equal(result.status, "failed");
  assert.notEqual(
    result.failureKind,
    "navigation_retry_exhausted",
    "a non-retryable failure after one attempt is not a retry-exhaustion outcome"
  );
  assert.equal(result.failureKind, "navigation_failed_non_retryable");
});

test("classifyHebDetailFailure: a non-retryable navigation failure classifies as connector_defect, not a retryable class", () => {
  assert.equal(classifyHebDetailFailure("navigation_failed_non_retryable"), "connector_defect");
});

// ─── #13: cross-page dedup (pagination-boundary repeat) ───────────────────

test("runForwardScan: an order id repeated across two list pages is only processed once", async () => {
  const { deps, emitted } = makeRecordingDeps({ wantsItems: false });
  const paginationNav = `<nav aria-label="Pagination"><a href="?page=1">1</a><a href="?page=2">2</a><a href="?page=3">3</a></nav>`;
  const pages: Record<number, string> = {
    1: `<html><body><main>
      <a href="/my-account/order-history/HEB1000000002">July 14, 2026 $10.00, 1 items</a>
      <a href="/my-account/order-history/HEB1000000001">July 13, 2026 $20.00, 2 items</a>
      ${paginationNav}
    </main></body></html>`,
    2: `<html><body><main>
      <a href="/my-account/order-history/HEB1000000001">July 13, 2026 $20.00, 2 items</a>
      <a href="/my-account/order-history/HEB1000000000">July 12, 2026 $30.00, 3 items</a>
      ${paginationNav}
    </main></body></html>`,
    3: `<html><body><h3>Order History</h3><nav aria-label="breadcrumb"></nav><div data-testid="empty"></div></body></html>`,
  };
  let currentPage = 1;
  const page = new Proxy(
    {},
    {
      get(_target, prop): unknown {
        if (prop === "goto") {
          return (url: string): Promise<null> => {
            const m = /page=(\d+)/.exec(url);
            currentPage = m?.[1] ? Number(m[1]) : 1;
            return Promise.resolve(null);
          };
        }
        if (prop === "waitForSelector") {
          return (): Promise<null> => Promise.resolve(null);
        }
        if (prop === "content") {
          return (): Promise<string> => Promise.resolve(pages[currentPage] ?? "");
        }
        if (prop === "url") {
          return (): string => `https://www.heb.com/my-account/your-orders?page=${currentPage}`;
        }
        throw new Error(`unexpected page.${String(prop)} in dedup test stub`);
      },
    }
  ) as Page;

  await runForwardScan(page, deps, makeRunFlags(), null);

  const orderIds = emitted.filter((r) => r.stream === "orders").map((r) => r.data.id);
  assert.deepEqual(
    orderIds.sort(),
    ["HEB1000000000", "HEB1000000001", "HEB1000000002"],
    "each distinct order id emits exactly once even though HEB1000000001 appears on both pages"
  );
});

test("runForwardScan: item-enriched scan (wantsItems: true) still fetches page 2 and dedupes the boundary repeat", async () => {
  // Regression test for review2's P1: pagination must be read from the LIST
  // page's own HTML, captured before any order-detail navigation. A stub
  // that overwrites page.content() with detail HTML on every order-detail
  // goto() reproduces the bug directly — if pagination is (re-)read from
  // page.content() after the per-order loop runs, it sees detail HTML (no
  // pagination nav), parseMaxPage returns 1, and the scan stops after page 1.
  const { deps, emitted } = makeRecordingDeps({ wantsItems: true, wantsOrders: true });
  const paginationNav = `<nav aria-label="Pagination"><a href="?page=1">1</a><a href="?page=2">2</a><a href="?page=3">3</a></nav>`;
  const listPages: Record<number, string> = {
    1: `<html><body><main>
      <a href="/my-account/order-history/HEB1000000002">July 14, 2026 $10.00, 1 items</a>
      <a href="/my-account/order-history/HEB1000000001">July 13, 2026 $20.00, 2 items</a>
      ${paginationNav}
    </main></body></html>`,
    2: `<html><body><main>
      <a href="/my-account/order-history/HEB1000000001">July 13, 2026 $20.00, 2 items</a>
      <a href="/my-account/order-history/HEB1000000000">July 12, 2026 $30.00, 3 items</a>
      ${paginationNav}
    </main></body></html>`,
    3: `<html><body><h3>Order History</h3><nav aria-label="breadcrumb"></nav><div data-testid="empty"></div></body></html>`,
  };
  let lastContent = "";
  const page = new Proxy(
    {},
    {
      get(_target, prop): unknown {
        if (prop === "goto") {
          return (url: string): Promise<null> => {
            const listMatch = /your-orders\?page=(\d+)/.exec(url);
            if (listMatch?.[1]) {
              lastContent = listPages[Number(listMatch[1])] ?? "";
              return Promise.resolve(null);
            }
            // Any order-detail navigation overwrites the shared page's
            // content with detail HTML — exactly what a real browser does,
            // and what silently truncated the buggy pre-fix scan.
            lastContent = DETAIL_HTML;
            return Promise.resolve(null);
          };
        }
        if (prop === "waitForSelector") {
          return (): Promise<null> => Promise.resolve(null);
        }
        if (prop === "content") {
          return (): Promise<string> => Promise.resolve(lastContent);
        }
        if (prop === "url") {
          return (): string => "https://www.heb.com/my-account/order-history/current";
        }
        throw new Error(`unexpected page.${String(prop)} in item-enriched pagination test stub`);
      },
    }
  ) as Page;

  await runForwardScan(page, deps, makeRunFlags(), null);

  const orderIds = emitted.filter((r) => r.stream === "orders").map((r) => r.data.id);
  assert.deepEqual(
    orderIds.sort(),
    ["HEB1000000000", "HEB1000000001", "HEB1000000002"],
    "page 2 must be fetched in the item-enriched journey, and the boundary-repeated order emits exactly once"
  );
  const itemOrderIds = emitted.filter((r) => r.stream === "order_items").map((r) => r.data.order_id);
  assert.deepEqual(
    itemOrderIds.sort(),
    ["HEB1000000000", "HEB1000000001", "HEB1000000002"],
    "each distinct order's items are hydrated exactly once, including the boundary-repeated order"
  );
});

// ─── review3 P1: a failed list-page goto() must not look like terminal exhaustion ──

test("runForwardScan: page 2's goto() rejecting must not be classified as terminal exhaustion (false-healthy coverage)", async () => {
  // Regression test for review3's P1: loadListPage() used to swallow every
  // goto() error with `.catch(() => undefined)`. If page 2's navigation
  // actually fails (page closed, ERR_ABORTED, timeout), the shared page keeps
  // whatever HTML it last had. Here that's page 1's list HTML (0 order cards
  // once page 1's cards are already consumed conceptually — we simulate by
  // leaving stale, cardless HTML in place), so extraction finds 0 orders and
  // the old code path would ask classifyEmptyListPage(pageNum=2), which
  // returns terminal purely because pageNum > 1 — a false "end of history".
  const { deps } = makeRecordingDeps({ wantsItems: false });
  const paginationNav = `<nav aria-label="Pagination"><a href="?page=1">1</a><a href="?page=2">2</a></nav>`;
  const page1Html = `<html><body><main>
    <a href="/my-account/order-history/HEB1000000001">July 13, 2026 $20.00, 2 items</a>
    ${paginationNav}
  </main></body></html>`;
  // What the shared page is left showing after page 2's goto() rejects:
  // stale content with no order cards and no "order" class markers, which is
  // exactly what classifyEmptyListPage's terminal branch would accept.
  const staleAfterFailedNav = `<html><body><h3>Order History</h3><nav aria-label="breadcrumb"></nav></body></html>`;
  let lastContent = "";
  const page = new Proxy(
    {},
    {
      get(_target, prop): unknown {
        if (prop === "goto") {
          return (url: string): Promise<null> => {
            const m = /your-orders\?page=(\d+)/.exec(url);
            const pageNum = m?.[1] ? Number(m[1]) : 1;
            if (pageNum === 1) {
              lastContent = page1Html;
              return Promise.resolve(null);
            }
            // Page 2's navigation fails; the shared page is left on stale,
            // cardless HTML — never updated to reflect a real page 2.
            lastContent = staleAfterFailedNav;
            return Promise.reject(new Error("page closed"));
          };
        }
        if (prop === "waitForSelector") {
          return (): Promise<null> => Promise.resolve(null);
        }
        if (prop === "content") {
          return (): Promise<string> => Promise.resolve(lastContent);
        }
        if (prop === "url") {
          return (): string => "https://www.heb.com/my-account/your-orders?page=2";
        }
        throw new Error(`unexpected page.${String(prop)} in failed-nav test stub`);
      },
    }
  ) as Page;

  await assert.rejects(
    () => runForwardScan(page, deps, makeRunFlags(), null),
    /heb_empty_list_page_navigation_failed/,
    "a failed list-page goto() followed by zero orders must surface an error, not a normal (false-healthy) return"
  );
});

test("runForwardScan: a genuine empty page 2 (successful goto, real end-of-history) still classifies terminal", async () => {
  // Companion/no-regression check: when the goto() itself SUCCEEDS and page 2
  // is legitimately the end of history, the scan must still stop normally
  // (return, not throw) with only page 1's order emitted.
  const { deps, emitted } = makeRecordingDeps({ wantsItems: false });
  const paginationNav = `<nav aria-label="Pagination"><a href="?page=1">1</a><a href="?page=2">2</a></nav>`;
  const pages: Record<number, string> = {
    1: `<html><body><main>
      <a href="/my-account/order-history/HEB1000000001">July 13, 2026 $20.00, 2 items</a>
      ${paginationNav}
    </main></body></html>`,
    2: `<html><body><h3>Order History</h3><nav aria-label="breadcrumb"></nav><div data-testid="empty"></div></body></html>`,
  };
  let currentPage = 1;
  const page = new Proxy(
    {},
    {
      get(_target, prop): unknown {
        if (prop === "goto") {
          return (url: string): Promise<null> => {
            const m = /page=(\d+)/.exec(url);
            currentPage = m?.[1] ? Number(m[1]) : 1;
            return Promise.resolve(null);
          };
        }
        if (prop === "waitForSelector") {
          return (): Promise<null> => Promise.resolve(null);
        }
        if (prop === "content") {
          return (): Promise<string> => Promise.resolve(pages[currentPage] ?? "");
        }
        if (prop === "url") {
          return (): string => `https://www.heb.com/my-account/your-orders?page=${currentPage}`;
        }
        throw new Error(`unexpected page.${String(prop)} in genuine-terminal test stub`);
      },
    }
  ) as Page;

  const newestOrderDate = await runForwardScan(page, deps, makeRunFlags(), null);

  assert.equal(newestOrderDate, "2026-07-13", "page 1's order must still be processed normally");
  const orderIds = emitted.filter((r) => r.stream === "orders").map((r) => r.data.id);
  assert.deepEqual(
    orderIds,
    ["HEB1000000001"],
    "a genuine end-of-history on page 2 (successful goto, no cards) must not throw or fabricate extra orders"
  );
});

// ─── #3: old-gap recovery lane ─────────────────────────────────────────────

function makeGap(orderId: string, orderDate = "2026-07-01"): BrowserCollectContext["detailGaps"][number] {
  return {
    detail_locator: { kind: "heb.order_detail", order_id: orderId, order_date: orderDate },
    gap_id: `gap_${orderId}`,
    record_key: orderId,
    reference_only: true,
    status: "pending",
    stream: "order_items",
  };
}

/** A legacy/pre-fix gap whose locator has no order_date at all (the shape
 *  buildHebDetailGap emitted before it started storing order_date). */
function makeLegacyGapWithoutDate(orderId: string): BrowserCollectContext["detailGaps"][number] {
  return {
    detail_locator: { kind: "heb.order_detail", order_id: orderId },
    gap_id: `gap_${orderId}`,
    record_key: orderId,
    reference_only: true,
    status: "pending",
    stream: "order_items",
  };
}

test("recoverPendingOrderItemDetailGaps: hydrates a pending order_items gap and emits DETAIL_GAP_RECOVERED", async () => {
  const { deps, emitted, protocolMessages } = makeRecordingDeps();
  const flags = makeRunFlags();
  const page = makePageStub({ content: DETAIL_HTML });

  const result = await recoverPendingOrderItemDetailGaps(
    page,
    { detailGaps: [makeGap("HEB1000000001")], emit: deps.emit, emitRecord: deps.emitRecord, emittedAt: deps.emittedAt },
    flags
  );

  assert.equal(result.recovered, 1);
  assert.equal(result.stoppedWithPending, false);
  assert.ok(
    emitted.some((r) => r.stream === "order_items" && r.data.order_id === "HEB1000000001"),
    "the recovered gap's items must emit as real order_items records"
  );
  const recovered = findDetailGapRecovered(protocolMessages);
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0]?.gap_id, "gap_HEB1000000001");
  assert.equal(recovered[0]?.record_key, "HEB1000000001");
  assert.equal(findDetailGaps(protocolMessages).length, 0, "a recovered gap must not re-emit a new pending gap");
});

test("recoverPendingOrderItemDetailGaps: a failed recovery re-emits a pending gap instead of silently dropping it", async () => {
  const { deps, emitted, protocolMessages } = makeRecordingDeps();
  const flags = makeRunFlags();
  const page = makePageStub({ content: NO_DETAIL_HTML });

  const result = await recoverPendingOrderItemDetailGaps(
    page,
    { detailGaps: [makeGap("HEB1000000002")], emit: deps.emit, emitRecord: deps.emitRecord, emittedAt: deps.emittedAt },
    flags
  );

  assert.equal(result.recovered, 0);
  assert.equal(result.stoppedWithPending, true);
  assert.equal(emitted.length, 0);
  const gaps = findDetailGaps(protocolMessages);
  assert.equal(gaps.length, 1, "the gap must be re-deferred, not dropped");
  assert.equal(gaps[0]?.record_key, "HEB1000000002");
});

test("recoverPendingOrderItemDetailGaps: a session-repair failure stops draining further gaps in the same page", async () => {
  const { deps, protocolMessages } = makeRecordingDeps();
  const flags = makeRunFlags();
  const page = makePageStub({ content: PASSWORD_FORM_HTML });

  const result = await recoverPendingOrderItemDetailGaps(
    page,
    {
      detailGaps: [makeGap("HEB1000000003"), makeGap("HEB1000000004")],
      emit: deps.emit,
      emitRecord: deps.emitRecord,
      emittedAt: deps.emittedAt,
    },
    flags
  );

  assert.equal(result.recovered, 0);
  assert.equal(flags.sessionRepairRequired, true);
  const gaps = findDetailGaps(protocolMessages);
  assert.deepEqual(
    gaps.map((g) => [g.record_key, g.last_error?.class]),
    [
      ["HEB1000000003", "owner_repair_required"],
      ["HEB1000000004", "owner_repair_required"],
    ],
    "both gaps re-defer as owner-repair; the browser is only actually touched once"
  );
});

test("recoverPendingOrderItemDetailGaps: a legacy gap with no order_date does NOT fabricate a date — it retains the pending gap", async () => {
  const { deps, emitted, protocolMessages } = makeRecordingDeps();
  const flags = makeRunFlags();
  const page = makePageStub({ content: DETAIL_HTML });

  const result = await recoverPendingOrderItemDetailGaps(
    page,
    {
      detailGaps: [makeLegacyGapWithoutDate("HEB1000000007")],
      emit: deps.emit,
      emitRecord: deps.emitRecord,
      emittedAt: deps.emittedAt,
    },
    flags
  );

  assert.equal(result.recovered, 0, "a dateless legacy gap must not count as recovered");
  assert.equal(result.stoppedWithPending, true);
  assert.equal(
    emitted.filter((r) => r.stream === "order_items").length,
    0,
    "no order_items record may be emitted with a fabricated order_date"
  );
  assert.equal(
    findDetailGapRecovered(protocolMessages).length,
    0,
    "a gap that could not be honestly recovered must not emit DETAIL_GAP_RECOVERED"
  );
  const gaps = findDetailGaps(protocolMessages);
  assert.equal(gaps.length, 1, "the gap must be retained (re-emitted as pending), not dropped");
  assert.equal(gaps[0]?.record_key, "HEB1000000007");
});

test("recoverPendingOrderItemDetailGapsBeforeForwardRun: recoveryOnly suppresses the forward walk", async () => {
  const { deps } = makeRecordingDeps();
  const flags = makeRunFlags();
  const page = makePageStub({ content: DETAIL_HTML });

  const result = await recoverPendingOrderItemDetailGapsBeforeForwardRun(
    page,
    { detailGaps: [makeGap("HEB1000000005")], emit: deps.emit, emitRecord: deps.emitRecord, emittedAt: deps.emittedAt },
    flags,
    { recoveryOnly: true, wantsItems: true }
  );

  assert.equal(result.recovered, 1);
  assert.equal(result.suppressForward, true, "recovery_only must suppress the forward scan even after recovering");
});

test("recoverPendingOrderItemDetailGapsBeforeForwardRun: order_items out of scope skips recovery entirely", async () => {
  const { deps } = makeRecordingDeps();
  const flags = makeRunFlags();

  const result = await recoverPendingOrderItemDetailGapsBeforeForwardRun(
    NEVER_CALLED_PAGE,
    { detailGaps: [makeGap("HEB1000000006")], emit: deps.emit, emitRecord: deps.emitRecord, emittedAt: deps.emittedAt },
    flags,
    { recoveryOnly: false, wantsItems: false }
  );

  assert.equal(result.recovered, 0);
  assert.equal(result.suppressForward, false, "a plain out-of-scope run must not suppress the forward walk");
});

// ─── #10: exhaustive DetailFailureKind classification sanity ──────────────

test("reasonForDetailFailure and classifyHebDetailFailure cover every current DetailFailureKind", () => {
  const kinds = [
    "deferred_budget",
    "navigation_failed_non_retryable",
    "navigation_retry_exhausted",
    "parse_missing",
    "session_repair_required",
  ] as const;
  for (const kind of kinds) {
    assert.doesNotThrow(() => reasonForDetailFailure(kind));
    assert.doesNotThrow(() => classifyHebDetailFailure(kind));
  }
});

test("recordDetailOutcome: hydrated/gap/skipped each land in the right accumulator set", () => {
  const coverage = newOrderItemsCoverage();
  recordDetailOutcome(coverage, "ord-h", "hydrated");
  recordDetailOutcome(coverage, "ord-g", "gap");
  recordDetailOutcome(coverage, "ord-s", "skipped");
  assert.deepEqual(coverage.required, ["ord-h", "ord-g", "ord-s"]);
  assert.deepEqual(coverage.hydrated, ["ord-h"]);
  assert.deepEqual(coverage.gap, ["ord-g"]);
  assert.deepEqual(coverage.optionalSkip, ["ord-s"]);
});
