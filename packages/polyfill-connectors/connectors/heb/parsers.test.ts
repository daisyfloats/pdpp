/**
 * Parser tests for the H-E-B connector.
 *
 * orders-list.html and order-detail.html mirror the REAL tag/class/attribute
 * structure captured from a live heb.com session on 2026-07-14 (see
 * heb-live-verify-report.md) — personal values (address, totals, order/
 * product ids, item names) are placeholders, but the DOM shape (card
 * boundary, item-row duplication, structured qty/price spans, department
 * sections) is real. orders-list-empty.html / incapsula-block.html /
 * sign-in-page.html remain synthetic (no live capture of those states) but
 * don't depend on any of the selectors this pass changed.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildOrderItemRecord,
  buildOrderRecord,
  diagnoseEmptyListPage,
  isIncapsulaBlocked,
  looksLoggedOut,
  orderItemId,
  parseCurrencyCents,
  parseDetailQuantity,
  parseMaxPage,
  parseOrderDate,
  parseOrderDetailDom,
  parseOrdersListDom,
  productImageUrl,
} from "./parsers.ts";

const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), "__fixtures__");

function fixture(name: string): string {
  return readFileSync(join(FIXTURES_DIR, name), "utf8");
}

// ─── Orders list page ─────────────────────────────────────────────────────

test("parseOrdersListDom extracts every order card on the list page", () => {
  const orders = parseOrdersListDom(fixture("orders-list.html"));
  assert.equal(orders.length, 3);
});

test("parseOrdersListDom parses curbside order fields", () => {
  const orders = parseOrdersListDom(fixture("orders-list.html"));
  const first = orders[0];
  assert.ok(first);
  assert.equal(first.orderId, "HEB1029384756");
  assert.equal(first.orderDateRaw, "Jul 14, 2026");
  assert.equal(first.fulfillmentMethod, "curbside");
  assert.equal(first.fulfillmentLocation, "H-E-B plus! Austin Mueller");
  assert.equal(first.status, "Delivered");
  assert.equal(first.total, "$87.45");
  assert.equal(first.itemCount, 12);
});

test("parseOrdersListDom parses delivery order fields", () => {
  const orders = parseOrdersListDom(fixture("orders-list.html"));
  const second = orders[1];
  assert.ok(second);
  assert.equal(second.orderId, "HEB1029384700");
  assert.equal(second.fulfillmentMethod, "delivery");
  assert.equal(second.fulfillmentLocation, "123 Placeholder Ave");
  assert.equal(second.status, "Processing");
});

test("parseOrdersListDom handles a zero-total canceled order", () => {
  const orders = parseOrdersListDom(fixture("orders-list.html"));
  const third = orders[2];
  assert.ok(third);
  assert.equal(third.status, "Order canceled");
  assert.equal(third.total, "$0.00");
  assert.equal(third.itemCount, 0);
});

test("parseOrdersListDom parses a comma-separated (thousands-grouped) total (S4 regression)", () => {
  const html = `<html><body><main>
    <div data-qe-id="orderDetailsCard">
      <p>July 14, 2026</p>
      <p>$1,234.56, 12 items</p>
      <p>Status: Delivered</p>
      <p>Curbside at H-E-B plus! Austin Mueller</p>
      <a href="/my-account/order-history/HEB1000000099">View details</a>
    </div>
  </main></body></html>`;
  const orders = parseOrdersListDom(html);
  const order = orders[0];
  assert.ok(order);
  assert.equal(order.total, "$1,234.56", "a thousands-grouped total must not be dropped to null");
  assert.equal(order.itemCount, 12);
});

test("parseOrdersListDom dedupes an order id link appearing twice", () => {
  const html = `<html><body><main>
    <div data-qe-id="orderDetailsCard">
      <p>July 14, 2026</p>
      <a href="/my-account/order-history/HEB1000000001">View details</a>
      <a href="/my-account/order-history/HEB1000000001">duplicate link</a>
    </div>
  </main></body></html>`;
  const orders = parseOrdersListDom(html);
  assert.equal(orders.length, 1);
});

test("parseOrdersListDom returns an empty array for a page with no order links", () => {
  const orders = parseOrdersListDom(fixture("orders-list-empty.html"));
  assert.deepEqual(orders, []);
});

test("parseMaxPage reads the highest page= from the pagination nav", () => {
  assert.equal(parseMaxPage(fixture("orders-list.html")), 3);
});

test("parseMaxPage defaults to 1 when there is no pagination nav", () => {
  assert.equal(parseMaxPage(fixture("orders-list-empty.html")), 1);
});

// ─── Order-detail page ────────────────────────────────────────────────────

test("parseOrderDetailDom extracts every line item", () => {
  const detail = parseOrderDetailDom(fixture("order-detail.html"));
  assert.ok(detail);
  assert.equal(detail.items.length, 3);
});

test("parseOrderDetailDom parses a whole-number quantity item with its department", () => {
  const detail = parseOrderDetailDom(fixture("order-detail.html"));
  const milk = detail?.items[0];
  assert.ok(milk);
  assert.equal(milk.name, "H-E-B Organic 2% Reduced Fat Milk");
  assert.equal(milk.productId, "123456789");
  assert.equal(milk.department, "Dairy & eggs");
  assert.equal(milk.quantity, 2);
  assert.equal(milk.lineTotal, "$4.29");
  assert.equal(milk.imageUrl, "https://images.heb.com/is/image/HEBGrocery/prd-small/123456789.jpg");
});

test("parseOrderDetailDom prefers the structured 'Qty: N of M' actual-fulfilled amount for a substituted item", () => {
  const detail = parseOrderDetailDom(fixture("order-detail.html"));
  const eggs = detail?.items[1];
  assert.ok(eggs);
  assert.equal(eggs.name, "H-E-B Select Ingredients Large Eggs");
  // Structured span says "Qty: 1 of 2" (1 = actual, substituted down from 2
  // ordered); the free-text a11y line still says "Quantity: 1 each" — the
  // structured actual-fulfilled amount is preferred.
  assert.equal(eggs.quantity, 1);
  assert.equal(eggs.lineTotal, "$3.98");
});

test("parseOrderDetailDom parses a weighted item's fractional actual-fulfilled quantity, never a truncated integer", () => {
  const detail = parseOrderDetailDom(fixture("order-detail.html"));
  const bananas = detail?.items[2];
  assert.ok(bananas);
  assert.equal(bananas.name, "Organic Bananas");
  assert.equal(bananas.department, "Fruit & vegetables");
  // Structured span "Qty: 1.2 of 1.2 lbs" — the real value is a fraction of a
  // pound, must not truncate/round to a false integer.
  assert.equal(bananas.quantity, 1.2);
  assert.equal(bananas.lineTotal, "$1.12");
});

// parseDetailQuantity: prefers the structured "Qty: N[ of M[ unit]]" span
// (actual fulfilled/charged amount) over the free-text "Quantity: ..." line
// (ordered amount). Falls back to the free-text line only when no structured
// span is present. Never fabricates/truncates a wrong integer.
test("parseDetailQuantity: a structured 'Qty: N' span parses cleanly", () => {
  assert.equal(parseDetailQuantity("Qty: 3"), 3);
});

test("parseDetailQuantity: a structured 'Qty: N of M unit' substitution reports the actual (first) amount", () => {
  assert.equal(parseDetailQuantity("Qty: 1.25 of 2.4 lbs"), 1.25);
});

test("parseDetailQuantity: a structured 'Qty: N of M' count substitution (no unit) reports the actual amount", () => {
  assert.equal(parseDetailQuantity("Qty: 3 of 4"), 3);
});

test("parseDetailQuantity: falls back to the free-text 'Quantity: N' line when no structured span is present", () => {
  assert.equal(parseDetailQuantity("Quantity: 3."), 3);
});

test("parseDetailQuantity: a free-text decimal weight with a unit returns null when no structured span is present (P1 regression)", () => {
  assert.equal(parseDetailQuantity("Quantity: 1.5 lb."), null);
});

test("parseDetailQuantity: a free-text whole-number weight with a unit returns null when no structured span is present", () => {
  assert.equal(parseDetailQuantity("Quantity: 2 kg"), null);
});

test("parseOrderDetailDom: every product-detail row emits a duplicate aria-hidden image-wrapper anchor with no name; the name anchor is selected instead (S2 regression)", () => {
  const html = `<html><body><main><ul>
    <li data-qe-id="itemRow">
      <div><a tabindex="-1" aria-hidden="true" href="/product-detail/ground-beef/700100"><img alt="Ground Beef"></a></div>
      <div>
        <a data-qe-id="itemRowDetailsName" href="/product-detail/ground-beef/700100">Ground Beef</a>
        <span data-qe-id="checkoutItemPrice">$8.97</span>
        <span data-qe-id="orderItemQty">Qty: 1.5 lb</span>
      </div>
    </li>
  </ul></main></body></html>`;
  const detail = parseOrderDetailDom(html);
  assert.equal(detail?.items.length, 1);
  const beef = detail?.items[0];
  assert.ok(beef);
  assert.equal(beef.name, "Ground Beef");
  assert.equal(beef.quantity, 1.5);
  assert.equal(beef.lineTotal, "$8.97");
});

test("parseOrderDetailDom dedupes a product-detail href appearing twice", () => {
  const html = `<html><body><main><ul>
    <li data-qe-id="itemRow">
      <a data-qe-id="itemRowDetailsName" href="/product-detail/x/500">Widget</a>
      <span data-qe-id="checkoutItemPrice">$1.00</span>
      <span data-qe-id="orderItemQty">Qty: 1</span>
    </li>
    <li data-qe-id="itemRow">
      <a data-qe-id="itemRowDetailsName" href="/product-detail/x/500">Widget</a>
      <span data-qe-id="checkoutItemPrice">$1.00</span>
      <span data-qe-id="orderItemQty">Qty: 1</span>
    </li>
  </ul></main></body></html>`;
  const detail = parseOrderDetailDom(html);
  assert.equal(detail?.items.length, 1);
});

test("parseOrderDetailDom returns null for a page with zero item rows", () => {
  const detail = parseOrderDetailDom(fixture("orders-list-empty.html"));
  assert.equal(detail, null);
});

test("productImageUrl zero-pads a short numeric product id to 9 digits", () => {
  assert.equal(productImageUrl("2001"), "https://images.heb.com/is/image/HEBGrocery/prd-small/000002001.jpg");
});

test("productImageUrl returns null for a non-numeric product id", () => {
  assert.equal(productImageUrl("abc-123"), null);
});

test("productImageUrl returns null for a decimal-shaped product id (P2 regression)", () => {
  // A malformed/variant href could yield a decimal-like last segment. The CDN
  // convention only documents plain zero-padded digit product ids — a decimal
  // must not produce a plausible-looking but invalid image URL.
  assert.equal(productImageUrl("123.45"), null);
});

test("productImageUrl returns null for a product id containing whitespace", () => {
  assert.equal(productImageUrl("123 45"), null);
  assert.equal(productImageUrl(" 12345"), null);
  assert.equal(productImageUrl("12345 "), null);
});

test("productImageUrl returns null for a null product id", () => {
  assert.equal(productImageUrl(null), null);
});

// ─── Incapsula block detection ────────────────────────────────────────────

test("isIncapsulaBlocked detects the documented empty-shell heuristic", () => {
  assert.equal(isIncapsulaBlocked(fixture("incapsula-block.html")), true);
});

test("isIncapsulaBlocked is false for a normal populated page", () => {
  assert.equal(isIncapsulaBlocked(fixture("orders-list.html")), false);
});

test("isIncapsulaBlocked is false for a legitimate empty terminal page (has h3/breadcrumb/testid)", () => {
  assert.equal(isIncapsulaBlocked(fixture("orders-list-empty.html")), false);
});

test("isIncapsulaBlocked is false for an iframe-free shallow page (no false positive from body size alone)", () => {
  const html = "<html><body><p>hi</p></body></html>";
  assert.equal(isIncapsulaBlocked(html), false);
});

// ─── Session probe (deep check) ──────────────────────────────────────────

test("looksLoggedOut is true for a sign-in URL", () => {
  assert.equal(looksLoggedOut("https://www.heb.com/sign-in", fixture("orders-list.html")), true);
});

test("looksLoggedOut is true when a password form is visible even on a non-matching URL", () => {
  assert.equal(looksLoggedOut("https://www.heb.com/my-account/your-orders", fixture("sign-in-page.html")), true);
});

test("looksLoggedOut is false for a normal orders page", () => {
  assert.equal(looksLoggedOut("https://www.heb.com/my-account/your-orders", fixture("orders-list.html")), false);
});

// ─── Empty-list-page diagnostics ─────────────────────────────────────────

test("diagnoseEmptyListPage reports zero order_cards for a legitimate terminal page", () => {
  const diag = diagnoseEmptyListPage(fixture("orders-list-empty.html"), "https://www.heb.com/my-account/your-orders");
  assert.equal(diag.order_cards, 0);
  assert.equal(diag.incapsula_block, false);
  assert.equal(diag.password_form, false);
});

test("diagnoseEmptyListPage flags an Incapsula block", () => {
  const diag = diagnoseEmptyListPage(fixture("incapsula-block.html"), "https://www.heb.com/my-account/your-orders");
  assert.equal(diag.incapsula_block, true);
});

// ─── Pure helpers ─────────────────────────────────────────────────────────

test("parseOrderDate normalizes a long-form US date to YYYY-MM-DD", () => {
  assert.equal(parseOrderDate("July 14, 2026"), "2026-07-14");
});

test("parseOrderDate returns null for unparseable input", () => {
  assert.equal(parseOrderDate("not a date"), null);
  assert.equal(parseOrderDate(null), null);
  assert.equal(parseOrderDate(undefined), null);
});

test("parseCurrencyCents converts a dollar string to integer cents", () => {
  assert.equal(parseCurrencyCents("$87.45"), 8745);
});

test("parseCurrencyCents handles thousands separators", () => {
  assert.equal(parseCurrencyCents("$1,234.56"), 123_456);
});

test("parseCurrencyCents returns null for null/empty input", () => {
  assert.equal(parseCurrencyCents(null), null);
  assert.equal(parseCurrencyCents(""), null);
});

test("orderItemId prefers product_id over name", () => {
  assert.equal(orderItemId("HEB123", { productId: "999", name: "Milk" }, 0), "HEB123|999");
});

test("orderItemId falls back to a normalized name + item index when product_id is absent", () => {
  assert.equal(
    orderItemId("HEB123", { productId: null, name: "  Organic   Bananas  " }, 0),
    "HEB123|organic bananas|0"
  );
});

test("orderItemId: two same-name, product-id-null items in one order get distinct ids", () => {
  const first = orderItemId("HEB123", { productId: null, name: "Fresh Produce" }, 0);
  const second = orderItemId("HEB123", { productId: null, name: "Fresh Produce" }, 1);
  assert.notEqual(first, second, "two null-product-id items with the same name must not collide");
  assert.equal(first, "HEB123|fresh produce|0");
  assert.equal(second, "HEB123|fresh produce|1");
});

// ─── Record builders ──────────────────────────────────────────────────────

test("buildOrderRecord maps a parsed list order into the emitted orders shape", () => {
  const orders = parseOrdersListDom(fixture("orders-list.html"));
  const first = orders[0];
  assert.ok(first);
  const record = buildOrderRecord(first, "2026-07-14", "2026-07-14T12:00:00.000Z");
  assert.equal(record.id, "HEB1029384756");
  assert.equal(record.order_date, "2026-07-14");
  assert.equal(record.fulfillment_method, "curbside");
  assert.equal(record.total_cents, 8745);
  assert.equal(record.fetched_at, "2026-07-14T12:00:00.000Z");
});

test("buildOrderItemRecord maps a parsed detail item into the emitted order_items shape", () => {
  const detail = parseOrderDetailDom(fixture("order-detail.html"));
  const milk = detail?.items[0];
  assert.ok(milk);
  const record = buildOrderItemRecord("HEB1029384756", "2026-07-14", milk, 0, "2026-07-14T12:00:00.000Z");
  assert.equal(record.id, "HEB1029384756|123456789");
  assert.equal(record.order_id, "HEB1029384756");
  assert.equal(record.name, "H-E-B Organic 2% Reduced Fat Milk");
  assert.equal(record.department, "Dairy & eggs");
  assert.equal(record.line_total_cents, 429);
  assert.equal(record.order_date, "2026-07-14");
});
