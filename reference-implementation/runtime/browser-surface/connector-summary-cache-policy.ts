import type { EphemeralBrowserRuntimeProjection } from "./ephemeral-health-projection.ts";

export interface ConnectorSummaryCacheValue {
  readonly connection_health: {
    readonly ephemeral_browser_runtime: EphemeralBrowserRuntimeProjection | null;
  };
}

export interface ConnectorSummaryCacheEntry<T extends ConnectorSummaryCacheValue> {
  readonly freshUntil: number;
  readonly generation: number;
  readonly promise?: Promise<T[]>;
  readonly staleUntil: number;
  readonly value?: T[];
}

export type ConnectorSummaryCacheDecision = "await_refresh" | "compute" | "return_fresh" | "return_stale_refresh";

function dynamicObservationExpiry(value: ConnectorSummaryCacheValue): number | null {
  const runtime = value.connection_health.ephemeral_browser_runtime;
  if (runtime?.surface_mode !== "dynamic-managed") {
    return null;
  }
  const expiry = runtime.allocator_observation?.expires_at;
  const parsed = expiry ? Date.parse(expiry) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * A dynamic allocator result is current capability evidence, never a
 * last-known-good result. Its earliest expiry therefore caps both fresh and
 * stale cache windows; ordinary sources retain their configured stale window.
 */
export function dynamicRuntimeObservationExpiry(value: readonly ConnectorSummaryCacheValue[]): number | null {
  let earliest: number | null = null;
  for (const summary of value) {
    earliest = earliestDynamicExpiry(earliest, dynamicObservationExpiry(summary));
  }
  return earliest;
}

function earliestDynamicExpiry(earliest: number | null, candidate: number | null): number | null {
  if (earliest === 0) {
    return 0;
  }
  if (candidate === 0) {
    return 0;
  }
  if (candidate === null) {
    return earliest;
  }
  if (earliest === null) {
    return candidate;
  }
  return Math.min(earliest, candidate);
}

export function connectorSummariesCacheWindow<T extends ConnectorSummaryCacheValue>(input: {
  readonly now: number;
  readonly staleMs: number;
  readonly ttlMs: number;
  readonly value: readonly T[];
}): { freshUntil: number; staleUntil: number } {
  const ordinaryFreshUntil = input.now + input.ttlMs;
  const dynamicExpiry = dynamicRuntimeObservationExpiry(input.value);
  const freshUntil = dynamicExpiry === null ? ordinaryFreshUntil : Math.min(ordinaryFreshUntil, dynamicExpiry);
  return {
    freshUntil,
    staleUntil: dynamicExpiry === null ? freshUntil + Math.max(0, input.staleMs) : freshUntil,
  };
}

function refreshDecision(entry: { readonly promise?: Promise<unknown> }): ConnectorSummaryCacheDecision {
  return entry.promise ? "await_refresh" : "compute";
}

function currentValueDecision<T extends ConnectorSummaryCacheValue>(
  entry: ConnectorSummaryCacheEntry<T>,
  now: number
): ConnectorSummaryCacheDecision | null {
  const dynamicExpiry = dynamicRuntimeObservationExpiry(entry.value ?? []);
  if (dynamicExpiry !== null && dynamicExpiry <= now) {
    return refreshDecision(entry);
  }
  if (entry.freshUntil > now) {
    return "return_fresh";
  }
  if (entry.staleUntil > now) {
    return "return_stale_refresh";
  }
  return refreshDecision(entry);
}

export function decideConnectorSummariesCacheRead<T extends ConnectorSummaryCacheValue>(
  entry: ConnectorSummaryCacheEntry<T> | undefined,
  now: number
): ConnectorSummaryCacheDecision {
  if (!entry?.value) {
    return refreshDecision(entry ?? {});
  }
  return currentValueDecision(entry, now) ?? refreshDecision(entry);
}
