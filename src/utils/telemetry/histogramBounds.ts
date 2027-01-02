/**
 * @fileoverview The bucket bounds the framework's histograms use, one list per
 * unit. OpenTelemetry's default bounds (0 to 10,000) suit millisecond values
 * under ten seconds only: a duration in seconds or a payload in bytes lands
 * almost whole in one bucket, and percentiles read from it mean nothing.
 * @module src/utils/telemetry/histogramBounds
 */

/**
 * Latency bucket upper bounds (ms, inclusive), shared by every `ms` histogram
 * and the usage report. Bucket i counts durations in (B[i-1], B[i]]: bucket 0
 * is <= 10, bucket 12 is > 60000.
 */
export const LATENCY_BOUNDS_MS = [
  10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000,
] as const;

/**
 * Bucket upper bounds (s, inclusive) for outbound HTTP requests: the list the
 * OpenTelemetry HTTP semantic conventions give for
 * `http.client.request.duration`, plus 30 and 60 for slow upstreams.
 */
export const REQUEST_DURATION_BOUNDS_S = [
  0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10, 30, 60,
] as const;

/** Payload bucket upper bounds (bytes, inclusive): 256 B to 4 MiB, each four times the last. */
export const PAYLOAD_BOUNDS_BYTES = [
  256, 1_024, 4_096, 16_384, 65_536, 262_144, 1_048_576, 4_194_304,
] as const;
