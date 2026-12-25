import { describe, expect, it } from 'bun:test';

import {
  buildAreaPath,
  buildBarPath,
  buildLinePath,
  computeNiceDomain,
  formatTickValue,
  nearestIndex,
  nearestScatterIndex,
  pickTickIndices,
  scaleLinear,
} from '../src/components/svg-chart.js';

describe('svg-chart geometry helpers', () => {
  it('computes nice domains for empty, zero, single, negative, and explicit bounds', () => {
    expect(computeNiceDomain([])).toEqual({ min: 0, max: 1, ticks: [0, 1] });
    expect(computeNiceDomain([0, 0, 0], { integer: true })).toEqual({ min: 0, max: 1, ticks: [0, 1] });
    expect(computeNiceDomain([1, 2, 3], { domain: [0, 100], ticks: [0, 50, 100] })).toEqual({
      min: 0,
      max: 100,
      ticks: [0, 50, 100],
    });

    const intDomain = computeNiceDomain([0, 7], { includeZero: true, integer: true });
    expect(intDomain.min).toBe(0);
    expect(intDomain.max).toBeGreaterThanOrEqual(7);
    expect(intDomain.ticks.every((t) => Number.isInteger(t))).toBe(true);

    const negDomain = computeNiceDomain([-12, -3], { includeZero: true });
    expect(negDomain.min).toBeLessThanOrEqual(-12);
    expect(negDomain.max).toBe(0);
    expect(negDomain.ticks).toContain(0);

    const mixedDomain = computeNiceDomain([-10, 20], { includeZero: true });
    expect(mixedDomain.min).toBeLessThanOrEqual(-10);
    expect(mixedDomain.max).toBeGreaterThanOrEqual(20);
    expect(mixedDomain.ticks).toContain(0);

    const scatterSingle = computeNiceDomain([42], { includeZero: false });
    expect(scatterSingle.min).toBeLessThan(42);
    expect(scatterSingle.max).toBeGreaterThan(42);
  });

  it('preserves tiny precision, handles extreme overflow ranges with unique finite ticks, and filters NaN values', () => {
    const tiny = computeNiceDomain([0, 1e-12], { includeZero: true });
    expect(tiny.min).toBe(0);
    expect(tiny.max).toBeGreaterThanOrEqual(1e-12);
    expect(tiny.ticks.every(Number.isFinite)).toBe(true);
    expect(tiny.ticks.some((t) => t > 0 && t <= 1e-12)).toBe(true);
    expect(new Set(tiny.ticks).size).toBe(tiny.ticks.length);

    const huge = computeNiceDomain([-1e308, 1e308], { includeZero: true });
    expect(huge.ticks).toEqual([-1e308, 0, 1e308]);
    expect(huge.ticks.every(Number.isFinite)).toBe(true);
    expect(new Set(huge.ticks).size).toBe(huge.ticks.length);

    const oneSidedHuge = computeNiceDomain([-1.7e308, 0], { includeZero: true });
    expect(oneSidedHuge.ticks.every(Number.isFinite)).toBe(true);
    expect(new Set(oneSidedHuge.ticks).size).toBe(oneSidedHuge.ticks.length);

    const singleHuge = computeNiceDomain([1e308], { includeZero: false });
    expect(singleHuge.ticks.every(Number.isFinite)).toBe(true);
    expect(new Set(singleHuge.ticks).size).toBe(singleHuge.ticks.length);

    expect(computeNiceDomain([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])).toEqual({
      min: 0,
      max: 1,
      ticks: [0, 1],
    });
    const withNaN = computeNiceDomain([Number.NaN, 2, 8], { includeZero: true });
    expect(withNaN.min).toBe(0);
    expect(withNaN.max).toBeGreaterThanOrEqual(8);
    expect(withNaN.ticks.every(Number.isFinite)).toBe(true);
    expect(
      buildLinePath([
        { x: 0, y: 10 },
        { x: 20, y: Number.NaN },
        { x: 40, y: 20 },
      ]),
    ).toBe('');
  });

  it('formats compact ticks cleanly including large and negative values', () => {
    expect(formatTickValue(0)).toBe('0');
    expect(formatTickValue(-0)).toBe('0');
    expect(formatTickValue(950)).toBe('950');
    expect(formatTickValue(12500)).toBe('12.5k');
    expect(formatTickValue(-15000)).toBe('-15k');
    expect(formatTickValue(2_000_000)).toBe('2M');
    expect(formatTickValue(1_500_000_000)).toBe('1.5B');
  });

  it('scales linearly and handles degenerate equal domains', () => {
    expect(scaleLinear(50, 0, 100, 100, 0)).toBe(50);
    expect(scaleLinear(5, 5, 5, 10, 90)).toBe(50);
  });

  it('thins x-axis ticks without dropping edge labels on wide plots', () => {
    expect(pickTickIndices(0, 400)).toEqual([]);
    expect(pickTickIndices(1, 400)).toEqual([0]);
    expect(pickTickIndices(4, 400, 48)).toEqual([0, 1, 2, 3]);

    const thinned = pickTickIndices(30, 300, 50);
    expect(thinned[0]).toBe(0);
    expect(thinned[thinned.length - 1]).toBe(29);
    expect(thinned.length).toBeLessThanOrEqual(7);
  });

  it('builds line and area paths for empty, single-point, gapped, and multi-point series', () => {
    expect(buildLinePath([])).toBe('');
    expect(buildLinePath([{ x: 10, y: 20 }])).toBe('');
    expect(buildAreaPath([{ x: 10, y: 20 }], 100)).toBe('');

    const two = buildLinePath([
      { x: 0, y: 10 },
      { x: 50, y: 30 },
    ]);
    expect(two).toBe('M 0 10 L 50 30');

    const gapped = buildLinePath([
      { x: 0, y: 10 },
      { x: 20, y: 20 },
      null,
      { x: 60, y: 15 },
      { x: 80, y: 5 },
      { x: 100, y: 25 },
    ]);
    expect(gapped.split('M ').length - 1).toBe(2);
    expect(gapped).toContain('C ');

    const area = buildAreaPath(
      [
        { x: 0, y: 10 },
        { x: 50, y: 30 },
        { x: 100, y: 20 },
      ],
      80,
    );
    expect(area.endsWith('L 100 80 L 0 80 Z')).toBe(true);
  });

  it('builds upward and downward rounded bars and ignores zero-height bars', () => {
    expect(buildBarPath(0, 0, 10, 0)).toBe('');
    expect(buildBarPath(10, 20, 12, 40, 4, false)).toContain('V 60 Z');
    expect(buildBarPath(10, 60, 12, 30, 4, true)).toContain('M 10 60 H 22');
  });

  it('finds nearest category and scatter indices within plot bounds', () => {
    expect(nearestIndex(50, 40, 100, 0, 'point')).toBeNull();
    expect(nearestIndex(10, 40, 100, 5, 'point')).toBeNull();
    expect(nearestIndex(40, 40, 100, 5, 'point')).toBe(0);
    expect(nearestIndex(140, 40, 100, 5, 'point')).toBe(4);
    expect(nearestIndex(90, 40, 100, 4, 'band')).toBe(2);

    const coords = [
      { x: 10, y: 10 },
      { x: 50, y: 50 },
      { x: 120, y: 120 },
    ];
    expect(nearestScatterIndex(48, 52, coords, 20)).toBe(1);
    expect(nearestScatterIndex(200, 200, coords, 20)).toBeNull();
  });
});
