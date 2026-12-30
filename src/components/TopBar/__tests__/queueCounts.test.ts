import { describe, expect, it } from 'vitest';
import { visibleRunCount } from '../queueCounts';

const loadedPage = [
  { hidden: true },
  { hidden: false },
  { hidden: true },
  {},
];

describe('visibleRunCount', () => {
  it('counts every run while hidden files are shown', () => {
    expect(
      visibleRunCount({
        showHidden: true,
        history: loadedPage,
        historyTotal: 120,
        historyHiddenTotal: 40,
      }),
    ).toBe(120);
  });

  it('subtracts the server-wide hidden tally, not the loaded page', () => {
    // The loaded page holds 2 hidden entries but the server says 40 across all
    // of history: subtracting the page's 2 would report 118 runs for a list of
    // 80. The tally has to span the same population as the total.
    expect(
      visibleRunCount({
        showHidden: false,
        history: loadedPage,
        historyTotal: 120,
        historyHiddenTotal: 40,
      }),
    ).toBe(80);
  });

  it('counts the loaded page rather than mixing scopes when there is no tally', () => {
    // 120 - 2 would be 118 runs for a list that may be showing none of them:
    // the page's hidden entries are not the history's. Count one population.
    expect(
      visibleRunCount({
        showHidden: false,
        history: loadedPage,
        historyTotal: 120,
        historyHiddenTotal: null,
      }),
    ).toBe(2);
  });

  it('reports nothing for a fully hidden history with no tally', () => {
    expect(
      visibleRunCount({
        showHidden: false,
        history: [{ hidden: true }, { hidden: true }],
        historyTotal: 114,
        historyHiddenTotal: null,
      }),
    ).toBe(0);
  });

  it('counts the loaded page when there is no server total at all', () => {
    expect(
      visibleRunCount({
        showHidden: false,
        history: loadedPage,
        historyTotal: null,
        historyHiddenTotal: null,
      }),
    ).toBe(2);
    expect(
      visibleRunCount({
        showHidden: true,
        history: loadedPage,
        historyTotal: null,
        historyHiddenTotal: null,
      }),
    ).toBe(4);
  });

  it('leaves out loaded runs hidden only by an output', () => {
    const image = { filename: 'a.png', subfolder: '', type: 'output' };
    const history = [{ hidden: true, outputs: { images: [image] } }, { outputs: { images: [image] } }, { hiddenOutput: true }, {}];
    const counts = { history, historyTotal: 120, historyHiddenTotal: 40, hiddenOutputIds: new Set(['output/a.png']) };
    expect(visibleRunCount({ ...counts, showHidden: false })).toBe(78);
    expect(visibleRunCount({ ...counts, showHidden: true })).toBe(120);
  });

  it('never reports a negative count when the tally outruns the total', () => {
    expect(
      visibleRunCount({
        showHidden: false,
        history: [],
        historyTotal: 3,
        historyHiddenTotal: 9,
      }),
    ).toBe(0);
  });
});
