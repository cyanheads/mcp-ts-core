/**
 * @fileoverview Typecheck coverage for `spillover()`'s options and result
 * (#501, #253). The canvas may be an instance or a factory, and a preview cut
 * short because no canvas was free cannot be read as a source that fit:
 * `truncated: true` beside `spilled: false` narrows to the refused result alone.
 * @module tests/types/canvas-spillover.test-d
 */

import { describe, expectTypeOf, it } from 'vitest';

import type { CanvasInstance } from '@/services/canvas/core/CanvasInstance.js';
import type {
  SpilloverFitResult,
  SpilloverOptions,
  SpilloverRefusedResult,
  SpilloverResult,
  SpilloverSpillResult,
} from '@/services/canvas/spillover.js';

type Item = { id: number };

const result = { spilled: false, previewRows: [] } as SpilloverResult<Item>;

describe('spillover() types (issues #501, #253)', () => {
  it('accepts an instance or a factory as the canvas', () => {
    type Canvas = SpilloverOptions<Item>['canvas'];
    expectTypeOf<CanvasInstance>().toExtend<Canvas>();
    expectTypeOf<() => Promise<CanvasInstance>>().toExtend<Canvas>();
    expectTypeOf<Promise<CanvasInstance>>().not.toExtend<Canvas>();
  });

  it('carries the canvas on a spill only', () => {
    if (result.spilled) {
      expectTypeOf(result).toEqualTypeOf<SpilloverSpillResult<Item>>();
      expectTypeOf(result.canvas).toEqualTypeOf<CanvasInstance>();
    } else {
      expectTypeOf(result).not.toHaveProperty('canvas');
    }
  });

  it('separates a refused spill from a source that fit', () => {
    if (!result.spilled && result.truncated) {
      expectTypeOf(result).toEqualTypeOf<SpilloverRefusedResult<Item>>();
    }
    if (!result.spilled && !result.truncated) {
      expectTypeOf(result).toEqualTypeOf<SpilloverFitResult<Item>>();
    }
  });

  it('keeps a truncated preview out of the type of a source that fit', () => {
    const fit: SpilloverFitResult<Item> = { spilled: false, previewRows: [] };
    expectTypeOf(fit.truncated).toEqualTypeOf<false | undefined>();
    // @ts-expect-error the preview of a source that fit is never cut short.
    const cut: SpilloverFitResult<Item> = { spilled: false, previewRows: [], truncated: true };
    expectTypeOf(cut).toEqualTypeOf<SpilloverFitResult<Item>>();
  });
});
