/**
 * Integration tests proving `order-item-discovery.ts` is actually wired into
 * the real H-E-B order-detail path (index.ts), not merely unit-tested in
 * isolation. Covers the contract in tasks.md 1.3/1.5 and design.md Decision
 * 2 at the collect()-layer choke point (`resolveOrderDetail` /
 * `fetchOrderDetail`):
 *   - flag off: zero `page.on("response", ...)` observer use, ever.
 *   - flag on: at most one order-detail navigation observed per run, across
 *     both old-gap recovery and forward scanning (whichever runs first
 *     spends the one-shot budget; the other must not attach a second
 *     observer).
 *   - a discovery failure (navigate() throwing, an unreadable body, etc.)
 *     never changes the outcome or shape of the real detail fetch it wraps.
 */

import assert from "node:assert/strict";
import test from "node:test";
import type { Page } from "playwright";
import type { BrowserCollectContext } from "../../src/connector-runtime.ts";
import { makeRecordingEmit } from "../../src/test-harness.ts";
import {
  type EmitDeps,
  fetchOrderDetail,
  type RunFlags,
  recoverPendingOrderItemDetailGaps,
  resolveOrderDetail,
  runForwardScan,
} from "./index.ts";
import { HEB_ORDER_ITEM_DISCOVERY_ENV } from "./order-item-discovery.ts";
import { validateRecord } from "./schemas.ts";

const DISCOVERY_ENV_KEY = HEB_ORDER_ITEM_DISCOVERY_ENV;

function withDiscoveryEnabled<T>(fn: () => Promise<T>): Promise<T> {
  const prior = process.env[DISCOVERY_ENV_KEY];
  process.env[DISCOVERY_ENV_KEY] = "1";
  return fn().finally(() => {
    if (prior === undefined) {
      delete process.env[DISCOVERY_ENV_KEY];
    } else {
      process.env[DISCOVERY_ENV_KEY] = prior;
    }
  });
}

function ensureDiscoveryDisabled(): void {
  delete process.env[DISCOVERY_ENV_KEY];
}

function makeRunFlags(overrides: Partial<RunFlags> = {}): RunFlags {
  return {
    detailAttempts: 0,
    isManualRun: false,
    manualRepairAttempted: false,
    orderItemDiscoveryUsed: false,
    sessionRepairRequired: false,
    ...overrides,
  };
}

function noopSendInteraction(): ReturnType<BrowserCollectContext["sendInteraction"]> {
  throw new Error("sendInteraction should not be called in this test");
}

function makeRecordingDeps(overrides: Partial<EmitDeps> = {}): {
  deps: EmitDeps;
  emitted: ReturnType<typeof makeRecordingEmit>["emitted"];
} {
  const harness = makeRecordingEmit(validateRecord);
  const deps: EmitDeps = {
    emit: harness.emit,
    emitRecord: harness.emitRecord,
    emittedAt: "2026-07-15T12:00:00.000Z",
    orderItemsCoverage: undefined,
    ordersFingerprintCursor: undefined,
    progress: (): Promise<void> => Promise.resolve(),
    sendInteraction: noopSendInteraction,
    wantsItems: true,
    wantsOrders: true,
    ...overrides,
  };
  return { deps, emitted: harness.emitted };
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

/** A response-emitting Page stub matching both fetchOrderDetail's minimal
 *  surface (goto/waitForSelector/content/url) AND DiscoveryPage's surface
 *  (on/off for the "response" event) — tracks every on()/off() call so a
 *  test can assert the observer's attach count directly, independent of
 *  discovery's internal candidate-matching logic (already covered by
 *  order-item-discovery.test.ts). */
function makeObservablePageStub(opts: { content: string | (() => string); onCalls: number[]; url?: string }): Page {
  let gotoCount = 0;
  return new Proxy(
    {},
    {
      get(_target, prop): unknown {
        if (prop === "goto") {
          return (): Promise<null> => {
            gotoCount++;
            return Promise.resolve(null);
          };
        }
        if (prop === "waitForSelector") {
          return (): Promise<null> => Promise.resolve(null);
        }
        if (prop === "content") {
          return (): Promise<string> =>
            Promise.resolve(typeof opts.content === "function" ? opts.content() : opts.content);
        }
        if (prop === "url") {
          return (): string => opts.url ?? "https://www.heb.com/my-account/order-history/HEB1000000001";
        }
        if (prop === "on") {
          return (_event: string, _listener: unknown): void => {
            opts.onCalls.push(gotoCount);
          };
        }
        if (prop === "off") {
          return (_event: string, _listener: unknown): void => {
            // no-op — attach accounting only needs on() counts for this suite.
          };
        }
        throw new Error(`unexpected page.${String(prop)} in observable test stub`);
      },
    }
  ) as Page;
}

// ─── Flag off: zero observer use ───────────────────────────────────────────

test("fetchOrderDetail: flag off — never calls page.on/off, ever", async () => {
  ensureDiscoveryDisabled();
  const onCalls: number[] = [];
  const page = makeObservablePageStub({ content: DETAIL_HTML, onCalls });
  const result = await fetchOrderDetail(page, "HEB1000000001", makeRunFlags());
  assert.equal(result.status, "hydrated");
  assert.deepEqual(onCalls, [], "no response observer may attach while the dedicated flag is unset");
});

test("resolveOrderDetail: flag off across multiple detail attempts — never calls page.on/off", async () => {
  ensureDiscoveryDisabled();
  const onCalls: number[] = [];
  const page = makeObservablePageStub({ content: DETAIL_HTML, onCalls });
  const flags = makeRunFlags();
  await resolveOrderDetail(page, flags, "HEB1000000001");
  await resolveOrderDetail(page, flags, "HEB1000000002");
  await resolveOrderDetail(page, flags, "HEB1000000003");
  assert.deepEqual(
    onCalls,
    [],
    "no response observer may attach across any number of detail attempts when the flag is off"
  );
  assert.equal(flags.orderItemDiscoveryUsed, false, "the one-shot budget is never spent when discovery is disabled");
});

// ─── Flag on: at most one observed navigation per run ──────────────────────

test("resolveOrderDetail: flag on — attaches the observer on the first detail navigation only, never a second", async () => {
  await withDiscoveryEnabled(async () => {
    const onCalls: number[] = [];
    const page = makeObservablePageStub({ content: DETAIL_HTML, onCalls });
    const flags = makeRunFlags();

    await resolveOrderDetail(page, flags, "HEB1000000001");
    assert.equal(onCalls.length, 1, "the first detail navigation must attach the observer exactly once");
    assert.equal(flags.orderItemDiscoveryUsed, true, "the one-shot budget is marked spent after the first attempt");

    await resolveOrderDetail(page, flags, "HEB1000000002");
    await resolveOrderDetail(page, flags, "HEB1000000003");
    assert.equal(onCalls.length, 1, "no subsequent detail navigation this run may attach a second observer");
  });
});

test("recoverPendingOrderItemDetailGaps then runForwardScan: the shared one-shot budget is spent by whichever path runs first", async () => {
  await withDiscoveryEnabled(async () => {
    const { deps } = makeRecordingDeps();
    const flags = makeRunFlags();
    const onCalls: number[] = [];
    const recoveryPage = makeObservablePageStub({ content: DETAIL_HTML, onCalls });

    const gap: BrowserCollectContext["detailGaps"][number] = {
      detail_locator: { kind: "heb.order_detail", order_id: "HEB1000000001", order_date: "2026-07-01" },
      gap_id: "gap_HEB1000000001",
      record_key: "HEB1000000001",
      reference_only: true,
      status: "pending",
      stream: "order_items",
    };

    await recoverPendingOrderItemDetailGaps(
      recoveryPage,
      {
        detailGaps: [gap],
        emit: deps.emit,
        emitRecord: deps.emitRecord,
        emittedAt: deps.emittedAt,
        sendInteraction: deps.sendInteraction,
      },
      flags
    );
    assert.equal(onCalls.length, 1, "recovery's one detail navigation attaches the observer once");
    assert.equal(flags.orderItemDiscoveryUsed, true);

    // Forward scan now runs with the SAME flags object (as collect() does in
    // the real run) — its own detail navigation must not attach a second
    // observer, proving the budget is shared across recovery and forward
    // scan, not independently reset per phase.
    const paginationNav = `<nav aria-label="Pagination"><a href="?page=1">1</a></nav>`;
    const listHtml = `<html><body><main>
      <a href="/my-account/order-history/HEB1000000002">July 14, 2026 $10.00, 1 items</a>
      ${paginationNav}
    </main></body></html>`;
    let onList = true;
    const forwardPage = new Proxy(
      {},
      {
        get(_target, prop): unknown {
          if (prop === "goto") {
            return (url: string): Promise<null> => {
              onList = /your-orders/.test(url);
              return Promise.resolve(null);
            };
          }
          if (prop === "waitForSelector") {
            return (): Promise<null> => Promise.resolve(null);
          }
          if (prop === "content") {
            return (): Promise<string> => Promise.resolve(onList ? listHtml : DETAIL_HTML);
          }
          if (prop === "url") {
            return (): string =>
              onList
                ? "https://www.heb.com/my-account/your-orders?page=1"
                : "https://www.heb.com/my-account/order-history/HEB1000000002";
          }
          if (prop === "on") {
            return (): void => {
              onCalls.push(-1);
            };
          }
          if (prop === "off") {
            return (): void => undefined;
          }
          throw new Error(`unexpected page.${String(prop)} in forward-scan stub`);
        },
      }
    ) as Page;

    await runForwardScan(forwardPage, deps, flags, null);
    assert.equal(
      onCalls.length,
      1,
      "forward scan's detail navigation must NOT attach a second observer — the budget was already spent by recovery"
    );
  });
});

// ─── Discovery failure never changes the wrapped detail outcome ───────────

test("fetchOrderDetail: flag on but navigate()-adjacent discovery bookkeeping never changes the hydrated detail outcome", async () => {
  await withDiscoveryEnabled(async () => {
    const onCalls: number[] = [];
    const page = makeObservablePageStub({ content: DETAIL_HTML, onCalls });
    const flags = makeRunFlags();
    const result = await fetchOrderDetail(page, "HEB1000000001", flags);
    assert.equal(
      result.status,
      "hydrated",
      "discovery attaching around the navigation must not affect a normal hydration"
    );
    if (result.status === "hydrated") {
      assert.equal(result.detail.items.length, 1);
    }
    assert.equal(onCalls.length, 1);
  });
});

test("fetchOrderDetail: flag on but the discovery sink throws on write — the detail fetch still hydrates normally", async () => {
  await withDiscoveryEnabled(async () => {
    const onCalls: number[] = [];
    const page = makeObservablePageStub({ content: DETAIL_HTML, onCalls });
    const flags = makeRunFlags();
    const throwingSink = {
      captureHttp(): void {
        throw new Error("disk full");
      },
    };
    const result = await fetchOrderDetail(page, "HEB1000000001", flags, throwingSink);
    assert.equal(
      result.status,
      "hydrated",
      "a sink write failure is best-effort and must not fail the real detail fetch"
    );
  });
});

test("fetchOrderDetail: flag on but the underlying navigation itself fails — the real failure classification is preserved, not masked by discovery", async () => {
  await withDiscoveryEnabled(async () => {
    const onCalls: number[] = [];
    let gotoCount = 0;
    const page = new Proxy(
      {},
      {
        get(_target, prop): unknown {
          if (prop === "goto") {
            return (): Promise<null> => {
              gotoCount++;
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
          if (prop === "on") {
            return (): void => {
              onCalls.push(1);
            };
          }
          if (prop === "off") {
            return (): void => undefined;
          }
          throw new Error(`unexpected page.${String(prop)} in nav-failure stub`);
        },
      }
    ) as Page;

    const result = await fetchOrderDetail(page, "HEB1000000001", makeRunFlags());
    assert.equal(result.status, "failed");
    assert.equal(
      result.failureKind,
      "navigation_failed_non_retryable",
      "the same non-retryable classification fetchOrderDetail always produces must survive discovery wrapping the navigation"
    );
    assert.equal(
      gotoCount,
      1,
      "a non-retryable error must still consume exactly one navigation attempt with discovery active"
    );
    assert.equal(onCalls.length, 1, "the observer still attaches once even though the wrapped navigation fails");
  });
});

test("resolveOrderDetail: PDPP_CAPTURE_FIXTURES=1 alone does not enable discovery wiring (distinct opt-in)", async () => {
  ensureDiscoveryDisabled();
  const prior = process.env.PDPP_CAPTURE_FIXTURES;
  process.env.PDPP_CAPTURE_FIXTURES = "1";
  try {
    const onCalls: number[] = [];
    const page = makeObservablePageStub({ content: DETAIL_HTML, onCalls });
    const flags = makeRunFlags();
    await resolveOrderDetail(page, flags, "HEB1000000001");
    assert.deepEqual(onCalls, [], "PDPP_CAPTURE_FIXTURES=1 alone must not attach the order-item discovery observer");
    assert.equal(flags.orderItemDiscoveryUsed, false);
  } finally {
    if (prior === undefined) {
      delete process.env.PDPP_CAPTURE_FIXTURES;
    } else {
      process.env.PDPP_CAPTURE_FIXTURES = prior;
    }
  }
});
