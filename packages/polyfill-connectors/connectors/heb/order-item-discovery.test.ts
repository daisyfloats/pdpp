import assert from "node:assert/strict";
import test from "node:test";
import {
  type DiscoveryCandidateResponse,
  type DiscoveryPage,
  type DiscoverySink,
  discoverOrderItemNetworkResponse,
  HEB_ORDER_ITEM_DISCOVERY_ENV,
  isOrderItemDiscoveryEnabled,
  runOrderItemNetworkDiscovery,
} from "./order-item-discovery.ts";

// ─── Fake page/response harness ────────────────────────────────────────────

function fakeResponse(args: {
  body?: Buffer | (() => Promise<Buffer>);
  method?: string;
  status?: number;
  url: string;
}): DiscoveryCandidateResponse {
  const method = args.method ?? "POST";
  return {
    body: () => (typeof args.body === "function" ? args.body() : Promise.resolve(args.body ?? Buffer.from("{}"))),
    headers: () => ({}),
    request: () => ({ method: () => method, postData: () => null }),
    status: () => args.status ?? 200,
    url: () => args.url,
  };
}

class FakePage implements DiscoveryPage {
  private listener: ((response: DiscoveryCandidateResponse) => void) | null = null;

  on(_event: "response", listener: (response: DiscoveryCandidateResponse) => void): void {
    this.listener = listener;
  }

  off(_event: "response", listener: (response: DiscoveryCandidateResponse) => void): void {
    if (this.listener === listener) {
      this.listener = null;
    }
  }

  emit(response: DiscoveryCandidateResponse): void {
    this.listener?.(response);
  }

  isAttached(): boolean {
    return this.listener !== null;
  }
}

const HEB_GRAPHQL_URL = "https://www.heb.com/graphql?operationName=OrderDetail";
const NOW = () => "2026-07-15T00:00:00.000Z";

// ─── Opt-in gating ──────────────────────────────────────────────────────────

test("isOrderItemDiscoveryEnabled is false when the flag is unset", () => {
  assert.equal(isOrderItemDiscoveryEnabled({}), false);
});

test("isOrderItemDiscoveryEnabled is false when only PDPP_CAPTURE_FIXTURES=1 is set (distinct opt-in)", () => {
  assert.equal(isOrderItemDiscoveryEnabled({ PDPP_CAPTURE_FIXTURES: "1" }), false);
});

test("isOrderItemDiscoveryEnabled is true only when the dedicated flag is exactly '1'", () => {
  assert.equal(isOrderItemDiscoveryEnabled({ [HEB_ORDER_ITEM_DISCOVERY_ENV]: "1" }), true);
  assert.equal(isOrderItemDiscoveryEnabled({ [HEB_ORDER_ITEM_DISCOVERY_ENV]: "true" }), false);
  assert.equal(isOrderItemDiscoveryEnabled({ [HEB_ORDER_ITEM_DISCOVERY_ENV]: "0" }), false);
});

// ─── Attach-before/detach-after discipline ─────────────────────────────────

test("discoverOrderItemNetworkResponse attaches the observer before navigate() and detaches after it resolves", async () => {
  const page = new FakePage();
  let attachedDuringNavigate = false;
  await discoverOrderItemNetworkResponse(
    page,
    (): Promise<void> => {
      attachedDuringNavigate = page.isAttached();
      return Promise.resolve();
    },
    { now: NOW }
  );
  assert.equal(attachedDuringNavigate, true, "observer must be attached while navigate() runs");
  assert.equal(page.isAttached(), false, "observer must be detached after navigate() resolves");
});

test("discoverOrderItemNetworkResponse detaches the observer even when navigate() throws (finally)", async () => {
  const page = new FakePage();
  const result = await discoverOrderItemNetworkResponse(
    page,
    (): Promise<void> => {
      throw new Error("navigation failed");
    },
    { now: NOW }
  );
  assert.equal(page.isAttached(), false, "observer must detach on navigation failure");
  assert.equal(result.kind, "error");
});

test("discoverOrderItemNetworkResponse is a no-op after navigate() resolves — a late response is not observed", async () => {
  const page = new FakePage();
  let capturedForLateEmit: DiscoveryCandidateResponse | null = null;
  const result = await discoverOrderItemNetworkResponse(
    page,
    (): Promise<void> => {
      capturedForLateEmit = fakeResponse({ url: HEB_GRAPHQL_URL });
      return Promise.resolve();
    },
    { now: NOW }
  );
  assert.equal(result.kind, "no_candidates");
  // Emitting after the fact must not retroactively affect the resolved result
  // (the listener was already detached).
  if (capturedForLateEmit) {
    page.emit(capturedForLateEmit);
  }
  assert.equal(result.kind, "no_candidates");
});

// ─── Origin/path/method filtering ──────────────────────────────────────────

test("discoverOrderItemNetworkResponse selects a single response matching the H-E-B GraphQL origin/path and POST method", async () => {
  const page = new FakePage();
  const result = await discoverOrderItemNetworkResponse(
    page,
    (): Promise<void> => {
      page.emit(fakeResponse({ url: HEB_GRAPHQL_URL, body: Buffer.from('{"data":{}}') }));
      return Promise.resolve();
    },
    { now: NOW }
  );
  assert.equal(result.kind, "selected");
  if (result.kind === "selected") {
    assert.equal(result.meta.path, "/graphql");
    assert.equal(result.meta.method, "POST");
    assert.equal(result.meta.operationName, "OrderDetail");
    assert.equal(result.body.toString(), '{"data":{}}');
  }
});

test("discoverOrderItemNetworkResponse ignores a non-heb.com host", async () => {
  const page = new FakePage();
  const result = await discoverOrderItemNetworkResponse(
    page,
    (): Promise<void> => {
      page.emit(fakeResponse({ url: "https://evil.example.com/graphql" }));
      return Promise.resolve();
    },
    { now: NOW }
  );
  assert.equal(result.kind, "no_candidates");
});

test("discoverOrderItemNetworkResponse ignores a non-graphql path on heb.com", async () => {
  const page = new FakePage();
  const result = await discoverOrderItemNetworkResponse(
    page,
    (): Promise<void> => {
      page.emit(fakeResponse({ url: "https://www.heb.com/my-account/your-orders" }));
      return Promise.resolve();
    },
    { now: NOW }
  );
  assert.equal(result.kind, "no_candidates");
});

test("discoverOrderItemNetworkResponse ignores a GET request to the graphql endpoint", async () => {
  const page = new FakePage();
  const result = await discoverOrderItemNetworkResponse(
    page,
    (): Promise<void> => {
      page.emit(fakeResponse({ url: HEB_GRAPHQL_URL, method: "GET" }));
      return Promise.resolve();
    },
    { now: NOW }
  );
  assert.equal(result.kind, "no_candidates");
});

test("discoverOrderItemNetworkResponse ignores a subdomain that merely contains heb.com in its path, not its host", async () => {
  const page = new FakePage();
  const result = await discoverOrderItemNetworkResponse(
    page,
    (): Promise<void> => {
      page.emit(fakeResponse({ url: "https://evil.example.com/heb.com/graphql" }));
      return Promise.resolve();
    },
    { now: NOW }
  );
  assert.equal(result.kind, "no_candidates");
});

// ─── No header/cookie/body persistence beyond allowlist ────────────────────

test("discoverOrderItemNetworkResponse's selected result exposes only allowlisted metadata (no headers/cookies/request body)", async () => {
  const page = new FakePage();
  const result = await discoverOrderItemNetworkResponse(
    page,
    (): Promise<void> => {
      page.emit(fakeResponse({ url: HEB_GRAPHQL_URL }));
      return Promise.resolve();
    },
    { now: NOW }
  );
  assert.equal(result.kind, "selected");
  if (result.kind === "selected") {
    const keys = Object.keys(result.meta).sort();
    assert.deepEqual(keys, ["bodyBytes", "method", "operationName", "path", "status", "timestamp"]);
  }
});

// ─── Candidate-count and body-size bounds ──────────────────────────────────

test("discoverOrderItemNetworkResponse bounds the persisted response body size", async () => {
  const page = new FakePage();
  const bigBody = Buffer.alloc(100, "a");
  const result = await discoverOrderItemNetworkResponse(
    page,
    (): Promise<void> => {
      page.emit(fakeResponse({ url: HEB_GRAPHQL_URL, body: bigBody }));
      return Promise.resolve();
    },
    { maxBodyBytes: 10, now: NOW }
  );
  assert.equal(result.kind, "selected");
  if (result.kind === "selected") {
    assert.equal(result.body.length, 10);
    assert.equal(result.meta.bodyBytes, 10);
  }
});

test("discoverOrderItemNetworkResponse fails closed (ambiguous) when candidate count exceeds the bound", async () => {
  const page = new FakePage();
  const result = await discoverOrderItemNetworkResponse(
    page,
    (): Promise<void> => {
      page.emit(fakeResponse({ url: HEB_GRAPHQL_URL }));
      page.emit(fakeResponse({ url: HEB_GRAPHQL_URL }));
      page.emit(fakeResponse({ url: HEB_GRAPHQL_URL }));
      return Promise.resolve();
    },
    { maxCandidates: 1, now: NOW }
  );
  assert.equal(result.kind, "ambiguous");
});

// ─── Ambiguous-candidate fail-closed ────────────────────────────────────────

test("discoverOrderItemNetworkResponse fails closed when more than one candidate matches the filter for one navigation", async () => {
  const page = new FakePage();
  const result = await discoverOrderItemNetworkResponse(
    page,
    (): Promise<void> => {
      page.emit(fakeResponse({ url: `${HEB_GRAPHQL_URL}` }));
      page.emit(fakeResponse({ url: "https://www.heb.com/graphql?operationName=Other" }));
      return Promise.resolve();
    },
    { now: NOW }
  );
  assert.equal(result.kind, "ambiguous");
  if (result.kind === "ambiguous") {
    assert.equal(result.candidateCount, 2);
  }
});

test("discoverOrderItemNetworkResponse does not select a parser branch when ambiguous (no body/meta on the result)", async () => {
  const page = new FakePage();
  const result = await discoverOrderItemNetworkResponse(
    page,
    (): Promise<void> => {
      page.emit(fakeResponse({ url: HEB_GRAPHQL_URL }));
      page.emit(fakeResponse({ url: HEB_GRAPHQL_URL }));
      return Promise.resolve();
    },
    { now: NOW }
  );
  assert.equal(result.kind, "ambiguous");
  assert.ok(!("body" in result));
  assert.ok(!("meta" in result));
});

test("discoverOrderItemNetworkResponse counts a matched-but-unreadable-body response toward ambiguity, never silently drops it", async () => {
  const page = new FakePage();
  const result = await discoverOrderItemNetworkResponse(
    page,
    (): Promise<void> => {
      page.emit(fakeResponse({ url: HEB_GRAPHQL_URL, body: () => Promise.reject(new Error("body read failed")) }));
      return Promise.resolve();
    },
    { now: NOW }
  );
  // Exactly one candidate matched the filter but its body could not be read
  // — this must fail closed (not silently report no_candidates, which would
  // wrongly suggest zero H-E-B GraphQL traffic occurred).
  assert.equal(result.kind, "ambiguous");
  assert.equal(result.candidateCount, 1);
});

// ─── Best-effort: capture failure never fails/delays/alters collection ────

test("discoverOrderItemNetworkResponse resolves (not throws) when navigate() itself throws", async () => {
  const page = new FakePage();
  const result = await discoverOrderItemNetworkResponse(
    page,
    (): Promise<void> => {
      throw new Error("synchronous navigation failure");
    },
    { now: NOW }
  );
  assert.equal(result.kind, "error");
  if (result.kind === "error") {
    assert.match(result.error, /synchronous navigation failure/);
  }
});

// ─── Persistence wiring (runOrderItemNetworkDiscovery) ─────────────────────

class FakeSink implements DiscoverySink {
  calls: { body: unknown; label: string; meta?: Record<string, unknown> }[] = [];

  captureHttp(label: string, body: unknown, meta?: Record<string, unknown>): void {
    this.calls.push({ body, label, ...(meta ? { meta } : {}) });
  }
}

test("runOrderItemNetworkDiscovery persists the selected response body + allowlisted metadata to the sink", async () => {
  const page = new FakePage();
  const sink = new FakeSink();
  const result = await runOrderItemNetworkDiscovery(
    page,
    (): Promise<void> => {
      page.emit(fakeResponse({ url: HEB_GRAPHQL_URL, body: Buffer.from('{"data":{"item":1}}') }));
      return Promise.resolve();
    },
    sink,
    { now: NOW }
  );
  assert.equal(result.kind, "selected");
  assert.equal(sink.calls.length, 1);
  assert.equal(sink.calls[0]?.label, "heb-order-item-discovery");
  assert.equal(sink.calls[0]?.body, '{"data":{"item":1}}');
  assert.deepEqual(Object.keys(sink.calls[0]?.meta ?? {}).sort(), [
    "bodyBytes",
    "method",
    "operationName",
    "path",
    "status",
    "timestamp",
  ]);
});

test("runOrderItemNetworkDiscovery persists nothing when discovery is ambiguous", async () => {
  const page = new FakePage();
  const sink = new FakeSink();
  const result = await runOrderItemNetworkDiscovery(
    page,
    (): Promise<void> => {
      page.emit(fakeResponse({ url: HEB_GRAPHQL_URL }));
      page.emit(fakeResponse({ url: HEB_GRAPHQL_URL }));
      return Promise.resolve();
    },
    sink,
    { now: NOW }
  );
  assert.equal(result.kind, "ambiguous");
  assert.equal(sink.calls.length, 0);
});

test("runOrderItemNetworkDiscovery persists nothing when there is no sink (opted out of persistence)", async () => {
  const page = new FakePage();
  const result = await runOrderItemNetworkDiscovery(
    page,
    (): Promise<void> => {
      page.emit(fakeResponse({ url: HEB_GRAPHQL_URL }));
      return Promise.resolve();
    },
    null,
    { now: NOW }
  );
  assert.equal(result.kind, "selected");
});

test("runOrderItemNetworkDiscovery resolves normally even when the sink write throws (best-effort)", async () => {
  const page = new FakePage();
  const throwingSink: DiscoverySink = {
    captureHttp(): void {
      throw new Error("disk full");
    },
  };
  const result = await runOrderItemNetworkDiscovery(
    page,
    (): Promise<void> => {
      page.emit(fakeResponse({ url: HEB_GRAPHQL_URL }));
      return Promise.resolve();
    },
    throwingSink,
    { now: NOW }
  );
  assert.equal(result.kind, "selected");
});

test("discoverOrderItemNetworkResponse awaits all in-flight body reads before evaluating (async race safety)", async () => {
  const page = new FakePage();
  const deferred: { resolve: (value: Buffer) => void } = { resolve: () => undefined };
  const slowBody = new Promise<Buffer>((resolve) => {
    deferred.resolve = resolve;
  });
  const resultPromise = discoverOrderItemNetworkResponse(
    page,
    (): Promise<void> => {
      page.emit(fakeResponse({ url: HEB_GRAPHQL_URL, body: () => slowBody }));
      // navigate() resolves before the body read settles.
      return Promise.resolve();
    },
    { now: NOW }
  );
  // Give the emit's synchronous listener a tick, then resolve the slow body.
  await new Promise((resolve) => setTimeout(resolve, 0));
  deferred.resolve(Buffer.from("late-but-real"));
  const result = await resultPromise;
  assert.equal(result.kind, "selected");
  if (result.kind === "selected") {
    assert.equal(result.body.toString(), "late-but-real");
  }
});
