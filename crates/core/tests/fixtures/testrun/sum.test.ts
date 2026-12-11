import { describe, expect, it, test } from 'vitest';
import { boom, sum } from './sum';

test('adds', () => {
  expect(sum(1, 2)).toBe(3);
});

test('adds wrong', () => {
  expect(sum(1, 2)).toBe(4);
});

describe('sum', () => {
  it('is commutative', () => {
    expect(sum(1, 2)).toBe(sum(2, 1));
  });

  describe('edge cases (odd)', () => {
    it('throws deep', () => {
      boom();
    });
    it.skip('is skipped', () => {});
    it.todo('is to do');
  });

  it.each([
    [1, 1, 2],
    [1, 2, 4],
  ])('adds %i and %i', (a, b, total) => {
    expect(sum(a, b)).toBe(total);
  });
});
