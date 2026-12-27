/**
 * @fileoverview Collects what the code under test records through a real OpenTelemetry SDK, for a
 * test that asserts exported values rather than calls on a mocked instrument.
 * @module tests/helpers/metric-reader
 */
import { type Attributes, metrics } from '@opentelemetry/api';
import { type DataPoint, MeterProvider, MetricReader } from '@opentelemetry/sdk-metrics';

/** Collects only when asked. */
class PullReader extends MetricReader {
  protected override async onForceFlush(): Promise<void> {}
  protected override async onShutdown(): Promise<void> {}
}

/** One exported metric, `undefined` when no series exists for the name. */
export interface CollectedMetric {
  description: string;
  points: Array<{ attributes: Attributes; value: number }>;
  unit: string;
}

/** A reader installed as the global `MeterProvider`'s, cumulative as the framework's exporter is. */
export interface InstalledMetricReader {
  /** Runs one collection, observable callbacks included, and returns its metrics by name. */
  collect: () => Promise<Map<string, CollectedMetric>>;
  /** Unregisters the provider, so later instruments are no-ops again. */
  uninstall: () => Promise<void>;
}

/** Registers a real `MeterProvider`. An instrument that binds when created must be created after this. */
export function installMetricReader(): InstalledMetricReader {
  const reader = new PullReader();
  const provider = new MeterProvider({ readers: [reader] });
  metrics.setGlobalMeterProvider(provider);
  return {
    collect: async () => {
      const { errors, resourceMetrics } = await reader.collect();
      if (errors.length > 0) throw new AggregateError(errors, 'Metric collection failed.');
      const collected = resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics);
      return new Map(
        collected.map(({ dataPoints, descriptor }) => [
          descriptor.name,
          {
            description: descriptor.description,
            points: (dataPoints as DataPoint<number>[]).map(({ attributes, value }) => ({
              attributes,
              value,
            })),
            unit: descriptor.unit,
          },
        ]),
      );
    },
    uninstall: async () => {
      metrics.disable();
      await provider.shutdown();
    },
  };
}
