import { describe, expect, it } from 'vitest';
import {
  anyOverlap,
  covers,
  intersectIntervals,
  mergeIntervals,
  subtractIntervals,
} from '../src/intervals.js';

const iv = (start: number, end: number) => ({ start, end });

describe('interval algebra', () => {
  it('merges overlapping and touching intervals and drops empty ones', () => {
    expect(mergeIntervals([iv(5, 8), iv(1, 3), iv(3, 4), iv(7, 9), iv(6, 6)])).toEqual([
      iv(1, 4),
      iv(5, 9),
    ]);
  });

  it('subtracts, splitting an interval around the removed part', () => {
    expect(subtractIntervals([iv(0, 10)], [iv(2, 3), iv(5, 7)])).toEqual([
      iv(0, 2),
      iv(3, 5),
      iv(7, 10),
    ]);
    expect(subtractIntervals([iv(0, 10)], [iv(-5, 20)])).toEqual([]);
    expect(subtractIntervals([iv(0, 4), iv(6, 10)], [iv(3, 7)])).toEqual([iv(0, 3), iv(7, 10)]);
  });

  it('intersects two merged lists', () => {
    expect(intersectIntervals([iv(0, 5), iv(8, 12)], [iv(3, 9), iv(11, 20)])).toEqual([
      iv(3, 5),
      iv(8, 9),
      iv(11, 12),
    ]);
    expect(intersectIntervals([iv(0, 2)], [iv(2, 4)])).toEqual([]);
  });

  it('treats intervals as half-open', () => {
    expect(covers([iv(0, 10)], 0, 10)).toBe(true);
    expect(covers([iv(0, 10)], 5, 11)).toBe(false);
    expect(covers([iv(0, 5), iv(6, 10)], 4, 7)).toBe(false);
    expect(anyOverlap([iv(10, 20)], 20, 30)).toBe(false);
    expect(anyOverlap([iv(10, 20)], 19, 30)).toBe(true);
  });
});
