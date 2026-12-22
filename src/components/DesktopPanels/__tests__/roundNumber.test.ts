import { describe, expect, it } from 'vitest';
import { roundNumber } from '@/components/DesktopPanels/panelWidgetActions';

describe('panel number widget commit', () => {
  it('does not round a FLOAT to its display precision', () => {
    expect(roundNumber(0.123, { precision: 2, float: true })).toBe(0.123);
    expect(roundNumber(1.5, { precision: 0, float: true })).toBe(1.5);
  });

  it('rounds by `round` and clamps, and keeps an INT whole', () => {
    expect(roundNumber(0.123, { precision: 2, round: 0.01, float: true })).toBe(0.12);
    expect(roundNumber(9, { max: 5, precision: 2 })).toBe(5);
    expect(roundNumber(1.6, { precision: 0 })).toBe(2);
  });
});
