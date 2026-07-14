// Parsed shapes for the H-E-B connector. Extracted from index.ts so
// parsers.ts and tests can import them without pulling in the Playwright-
// flavored runtime entry. Mirrors connectors/amazon/types.ts.

export type FulfillmentMethod = "curbside" | "delivery" | "unknown";

/** One order card scraped from the order-history list page. */
export interface ListPageOrder {
  fulfillmentLocation: string | null;
  fulfillmentMethod: FulfillmentMethod;
  itemCount: number | null;
  orderDateRaw: string | null;
  orderId: string;
  status: string | null;
  total: string | null;
}

/** One line item scraped from the order-detail page. */
export interface DetailItem {
  department: string | null;
  imageUrl: string | null;
  lineTotal: string | null;
  name: string;
  productId: string | null;
  productUrl: string | null;
  quantity: number | null;
}

export interface OrderDetail {
  items: DetailItem[];
}

// Shape of the emitted `orders` stream record. Field names + nullability
// match the schemas.ts zod shape and manifests/heb.json.
export interface OrdersRecord {
  fetched_at: string;
  fulfillment_location: string | null;
  fulfillment_method: FulfillmentMethod;
  id: string;
  item_count: number | null;
  order_date: string;
  status: string | null;
  total: string | null;
  total_cents: number | null;
  [field: string]: unknown;
}

// Shape of the emitted `order_items` stream record.
export interface OrderItemRecord {
  department: string | null;
  fetched_at: string;
  id: string;
  image_url: string | null;
  line_total: string | null;
  line_total_cents: number | null;
  name: string;
  order_date: string;
  order_id: string;
  product_id: string | null;
  product_url: string | null;
  quantity: number | null;
  [field: string]: unknown;
}

/** Diagnostics captured when an order-history list page returns zero orders,
 *  used to distinguish "no more orders" from selector drift from an Incapsula
 *  challenge. Mirrors connectors/amazon/types.ts ListPageDiagnostics. */
export interface ListPageDiagnostics {
  any_card: number;
  body_preview: string;
  incapsula_block: boolean;
  order_cards: number;
  password_form: boolean;
  title: string;
  url: string;
}
