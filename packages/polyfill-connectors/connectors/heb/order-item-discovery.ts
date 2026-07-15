/**
 * H-E-B order-item network discovery — a dedicated, restricted, opt-in
 * response-capture mode, distinct from the runtime's general
 * `PDPP_CAPTURE_FIXTURES=1` capture (which additionally enables DOM,
 * screenshot, record, and Playwright trace capture for the whole run — see
 * src/fixture-capture.ts's header comment). This module exists to answer one
 * question exactly once, with a minimal capture footprint: does the
 * authenticated H-E-B order-item GraphQL response carry a named GTIN/UPC/EAN
 * field on a purchase line? (openspec/changes/complete-heb-structured-collection/
 * design.md Decision 2.)
 *
 * Contract (design.md Decision 2 / spec.md "authenticated order-item network
 * discovery SHALL be opt-in, restricted to one navigation, and
 * non-authoritative until evidenced"):
 *   - opt-in via a dedicated flag (`PDPP_HEB_DISCOVER_ORDER_ITEM_NETWORK=1`),
 *     never enabled merely because `PDPP_CAPTURE_FIXTURES=1` is set;
 *   - the observer attaches immediately before ONE owner-selected
 *     order-detail navigation and detaches in a `finally` block once that
 *     navigation resolves, fails, or times out — never left attached for the
 *     rest of the run;
 *   - filters candidates to the exact H-E-B GraphQL origin/path and POST
 *     method — it does not observe other requests;
 *   - correlates the selected response to the one active navigation in
 *     memory only; it NEVER persists request headers, cookies, or request
 *     body;
 *   - bounds both the number of candidate responses considered and the
 *     persisted response body size;
 *   - persists only an allowlisted metadata set (status, path, operation
 *     name when recoverable, timestamp) plus the one selected response body;
 *   - if more than one candidate matches the filter and the allowlisted
 *     metadata cannot disambiguate which corresponds to the navigation,
 *     discovery fails closed: nothing is persisted, no parser branch is
 *     selected;
 *   - capture failure is diagnostic-only and must never fail, delay, or
 *     alter collection.
 *
 * This module does not implement a GraphQL client or replay a captured
 * operation — it is discovery only. A later, separately evidenced task reads
 * the persisted response and decides the GTIN/no-GTIN branch (design.md
 * Decision 2's two mutually exclusive branches).
 */

const HEB_GRAPHQL_HOST_RE = /(^|\.)heb\.com$/i;
const HEB_GRAPHQL_PATH_RE = /\/graphql/i;
const DEFAULT_MAX_CANDIDATES = 20;
const DEFAULT_MAX_BODY_BYTES = 1_000_000;
const OPERATION_NAME_QUERY_KEYS = ["operationName", "op"] as const;

export const HEB_ORDER_ITEM_DISCOVERY_ENV = "PDPP_HEB_DISCOVER_ORDER_ITEM_NETWORK";

/** Returns true only when the dedicated discovery flag is explicitly "1".
 *  `PDPP_CAPTURE_FIXTURES=1` alone (the general capture mode) SHALL NOT
 *  enable this — the two are deliberately independent opt-ins. */
export function isOrderItemDiscoveryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[HEB_ORDER_ITEM_DISCOVERY_ENV] === "1";
}

/** Minimal response shape this module needs — matches Playwright's
 *  `Response`'s relevant surface, kept narrow so tests can supply a plain
 *  object instead of a real browser response. */
export interface DiscoveryCandidateResponse {
  body(): Promise<Buffer>;
  headers(): Record<string, string>;
  request(): { method(): string; postData(): string | null };
  status(): number;
  url(): string;
}

/** Minimal page shape this module needs to attach/detach a response
 *  listener — matches Playwright's `Page`'s relevant surface. */
export interface DiscoveryPage {
  off(event: "response", listener: (response: DiscoveryCandidateResponse) => void): void;
  on(event: "response", listener: (response: DiscoveryCandidateResponse) => void): void;
}

/** Allowlisted metadata persisted for a candidate — no headers, cookies, or
 *  request body ever appear here. */
export interface DiscoveryCandidateMeta {
  bodyBytes: number;
  method: string;
  operationName: string | null;
  path: string;
  status: number;
  timestamp: string;
}

export type OrderItemDiscoveryResult =
  | {
      body: Buffer;
      candidateCount: number;
      kind: "selected";
      meta: DiscoveryCandidateMeta;
    }
  | { candidateCount: number; kind: "ambiguous"; reason: string }
  | { candidateCount: 0; kind: "no_candidates" }
  | { error: string; kind: "error" };

export interface OrderItemDiscoveryOptions {
  maxBodyBytes?: number;
  maxCandidates?: number;
  now?: () => string;
}

/** Extracts a best-effort GraphQL operation name from the request URL's
 *  query string (e.g. `?operationName=OrderDetail`) — never from the request
 *  body (the contract forbids persisting the body of anything but the one
 *  selected response, and never persists it as a "header/body" value; this
 *  reads only the already-public URL). Returns null when not recoverable. */
function operationNameFromUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    for (const key of OPERATION_NAME_QUERY_KEYS) {
      const value = parsed.searchParams.get(key);
      if (value) {
        return value;
      }
    }
  } catch {
    return null;
  }
  return null;
}

function matchesHebGraphqlEndpoint(url: string, method: string): boolean {
  if (method !== "POST") {
    return false;
  }
  try {
    const parsed = new URL(url);
    return HEB_GRAPHQL_HOST_RE.test(parsed.hostname) && HEB_GRAPHQL_PATH_RE.test(parsed.pathname);
  } catch {
    return false;
  }
}

/**
 * Run one restricted discovery pass scoped to `navigate()` — attaches the
 * response observer immediately before calling `navigate()`, detaches it in
 * a `finally` block regardless of how `navigate()` settles, and resolves to
 * exactly one of: a selected response (unambiguous single candidate),
 * ambiguous (more than one candidate, undecidable from allowlisted
 * metadata), no_candidates (the navigation produced zero matching
 * responses), or error (a defensive catch-all — discovery failure never
 * throws out of this function; the caller treats it as diagnostic-only and
 * proceeds with collection unaffected).
 */
export async function discoverOrderItemNetworkResponse(
  page: DiscoveryPage,
  navigate: () => Promise<void>,
  options: OrderItemDiscoveryOptions = {}
): Promise<OrderItemDiscoveryResult> {
  const maxCandidates = options.maxCandidates ?? DEFAULT_MAX_CANDIDATES;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const now = options.now ?? (() => new Date().toISOString());

  const candidates: { body: Buffer; meta: DiscoveryCandidateMeta }[] = [];
  // Every matched response's body() read is tracked here so the caller can
  // await full drain before evaluating candidates — body() resolves
  // asynchronously and can otherwise still be in flight when `navigate()`
  // settles and the listener detaches, silently dropping a legitimate
  // candidate (or under-counting an ambiguous set) from a race, not a
  // deliberate filter decision.
  const pendingBodyReads: Promise<void>[] = [];
  let matchedCount = 0;
  let overflowed = false;

  const onResponse = (response: DiscoveryCandidateResponse): void => {
    const method = response.request().method();
    const url = response.url();
    if (!matchesHebGraphqlEndpoint(url, method)) {
      return;
    }
    matchedCount++;
    if (matchedCount > maxCandidates) {
      overflowed = true;
      return;
    }
    // A response whose body() rejects (aborted mid-read, etc.) is dropped —
    // never surfaced as a selectable candidate — consistent with "capture
    // failure must never fail, delay, or alter collection."
    const read = response
      .body()
      .then((rawBody) => {
        const bounded = rawBody.subarray(0, maxBodyBytes);
        let path = url;
        try {
          path = new URL(url).pathname;
        } catch {
          // keep the raw url as a fallback path value
        }
        candidates.push({
          body: bounded,
          meta: {
            bodyBytes: bounded.length,
            method,
            operationName: operationNameFromUrl(url),
            path,
            status: response.status(),
            timestamp: now(),
          },
        });
      })
      .catch((): undefined => undefined);
    pendingBodyReads.push(read);
  };

  try {
    page.on("response", onResponse);
    try {
      await navigate();
    } finally {
      page.off("response", onResponse);
      await Promise.all(pendingBodyReads);
    }
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err), kind: "error" };
  }

  // `matchedCount` (every response that passed the origin/path/method filter,
  // whether or not its body read later succeeded) is the authoritative signal
  // for ambiguity/overflow — a matched-but-failed-body-read candidate must
  // still count toward "more than one candidate was observed," not silently
  // vanish because its body() promise happened to reject.
  if (matchedCount === 0) {
    return { candidateCount: 0, kind: "no_candidates" };
  }
  if (matchedCount > 1 || overflowed) {
    return {
      candidateCount: matchedCount,
      kind: "ambiguous",
      reason: overflowed
        ? "candidate count exceeded the bound before disambiguation was possible"
        : "more than one candidate response matched the H-E-B GraphQL origin/path and POST filter for this navigation",
    };
  }
  const only = candidates[0];
  if (!only) {
    // Exactly one response matched the filter, but its body read failed —
    // there is nothing to select, and it is not "no candidates" either
    // (a candidate WAS observed). Fail closed rather than guess.
    return {
      candidateCount: 1,
      kind: "ambiguous",
      reason: "the one matched candidate's response body could not be read",
    };
  }
  return { body: only.body, candidateCount: 1, kind: "selected", meta: only.meta };
}

/** Minimal capture-sink surface this module writes to — matches
 *  `CaptureSession.captureHttp`'s relevant surface (src/fixture-capture.ts). */
export interface DiscoverySink {
  captureHttp(label: string, body: unknown, meta?: Record<string, unknown>): void;
}

/**
 * Run discovery for one owner-selected order-detail navigation and, on a
 * clean single-candidate selection, persist the response body plus
 * allowlisted metadata to the existing gitignored raw capture sink under a
 * label distinct from generic `PDPP_CAPTURE_FIXTURES=1` DOM/screenshot/trace
 * capture. Best-effort end-to-end: any discovery outcome other than
 * "selected" persists nothing, and a sink write failure is caught and never
 * propagates — this function's return value is diagnostic-only and must
 * never affect collection.
 */
export async function runOrderItemNetworkDiscovery(
  page: DiscoveryPage,
  navigate: () => Promise<void>,
  sink: DiscoverySink | null,
  options: OrderItemDiscoveryOptions = {}
): Promise<OrderItemDiscoveryResult> {
  const result = await discoverOrderItemNetworkResponse(page, navigate, options);
  if (result.kind === "selected" && sink) {
    try {
      sink.captureHttp("heb-order-item-discovery", result.body.toString("utf8"), { ...result.meta });
    } catch {
      // Persistence is best-effort; the discovery result itself is still
      // returned to the caller for in-memory use this run only.
    }
  }
  return result;
}
