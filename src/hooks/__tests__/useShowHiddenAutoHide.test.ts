import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUTO_HIDE_MINUTE_CHOICES,
  DEFAULT_AUTO_HIDE_MINUTES,
  IDLE_POLL_MS,
  useShowHiddenStore,
} from '@/hooks/useShowHidden';

const MINUTE = 60_000;
const START = 1_700_000_000_000;

const state = () => useShowHiddenStore.getState();

/** The on-screen poll, ticking every interval from the last time it ran up to `at`. */
function pollUntil(at: number): boolean {
  for (let tick = state().seenAt! + IDLE_POLL_MS; tick < at; tick += IDLE_POLL_MS) {
    if (state().noteIdleCheck(tick)) return true;
  }
  return state().noteIdleCheck(at);
}

describe('re-hiding hidden files after time away', () => {
  beforeEach(() => {
    useShowHiddenStore.setState({
      showHidden: true,
      autoHideMinutes: DEFAULT_AUTO_HIDE_MINUTES,
      backgroundedAt: null,
      lastActiveAt: START,
      seenAt: START,
    });
  });

  it('offers the documented waits and defaults to five minutes', () => {
    expect(AUTO_HIDE_MINUTE_CHOICES).toEqual([0, 5, 10, 20, 30, 60, 90]);
    expect(DEFAULT_AUTO_HIDE_MINUTES).toBe(5);
  });

  it('keeps the files showing when the app comes back inside the wait', () => {
    state().noteBackgrounded(START);
    expect(state().showHidden).toBe(true);

    expect(state().noteForegrounded(START + 4 * MINUTE)).toBe(false);
    expect(state().showHidden).toBe(true);
    // The wait is spent; a later return starts from nothing rather than
    // carrying the old timestamp forward.
    expect(state().backgroundedAt).toBeNull();
  });

  it('hides them once the wait is up', () => {
    state().noteBackgrounded(START);
    expect(state().noteForegrounded(START + 5 * MINUTE)).toBe(true);
    expect(state().showHidden).toBe(false);
  });

  it('hides them on the way out when the wait is zero', () => {
    useShowHiddenStore.setState({ autoHideMinutes: 0 });
    // Acting on return would leave the app-switcher card showing the files.
    expect(state().noteBackgrounded(START)).toBe(true);
    expect(state().showHidden).toBe(false);
    expect(state().backgroundedAt).toBeNull();
  });

  it('never touches them when the preference is off', () => {
    useShowHiddenStore.setState({ autoHideMinutes: null });
    state().noteBackgrounded(START);
    expect(state().backgroundedAt).toBeNull();

    expect(state().noteForegrounded(START + 24 * 60 * MINUTE)).toBe(false);
    expect(state().showHidden).toBe(true);
  });

  it('does nothing while hidden files are not being shown', () => {
    useShowHiddenStore.setState({ showHidden: false });
    expect(state().noteBackgrounded(START)).toBe(false);
    expect(state().backgroundedAt).toBeNull();
    expect(state().showHidden).toBe(false);
  });

  it('treats a clock that went backwards as an expired wait', () => {
    state().noteBackgrounded(START);
    // A device time change or a resumed suspend can hand back an earlier
    // instant; holding the files open on that reading is the wrong way to fail.
    expect(state().noteForegrounded(START - 60 * MINUTE)).toBe(true);
    expect(state().showHidden).toBe(false);
  });

  it('drops a pending wait when the switch is used by hand', () => {
    state().noteBackgrounded(START);
    state().toggleShowHidden();
    expect(state().showHidden).toBe(false);
    expect(state().backgroundedAt).toBeNull();

    state().setShowHidden(true);
    // Turning it back on starts the clock over rather than inheriting the wait
    // that was already running when it went off.
    expect(state().backgroundedAt).toBeNull();
    expect(state().noteForegrounded(START + 90 * MINUTE)).toBe(false);
    expect(state().showHidden).toBe(true);
  });

  it('counts a second report of leaving as part of the same absence', () => {
    // visibilitychange and pagehide both fire on iOS; the later one must not
    // restart the wait.
    state().noteBackgrounded(START);
    state().noteBackgrounded(START + 3 * MINUTE);
    expect(state().noteForegrounded(START + 5 * MINUTE)).toBe(true);
  });

  describe('left open but untouched', () => {
    it('hides them once the tab has sat idle for the wait', () => {
      // A desktop tab on the outputs page fires no visibility event at all, so
      // the away path never sees it.
      expect(pollUntil(START + 4 * MINUTE)).toBe(false);
      expect(state().showHidden).toBe(true);

      expect(pollUntil(START + 5 * MINUTE)).toBe(true);
      expect(state().showHidden).toBe(false);
    });

    it('restarts the wait on any sign of life', () => {
      expect(pollUntil(START + 4 * MINUTE)).toBe(false);
      state().noteActivity(START + 4 * MINUTE);
      expect(pollUntil(START + 8 * MINUTE)).toBe(false);
      expect(state().showHidden).toBe(true);

      expect(pollUntil(START + 9 * MINUTE)).toBe(true);
    });

    it('leaves a zero wait to the away path alone', () => {
      useShowHiddenStore.setState({ autoHideMinutes: 0 });
      // Zero means "as soon as I leave". Read as idleness it would clear the
      // switch the moment anyone stopped moving the mouse.
      expect(pollUntil(START + 60 * MINUTE)).toBe(false);
      expect(state().showHidden).toBe(true);
    });

    it('settles an away mark whose return was never reported', () => {
      state().noteBackgrounded(START);
      // The poll only runs on screen, so a tick with the mark still set means
      // the return was missed; the time away decides, not the time idle.
      expect(state().noteIdleCheck(START + 6 * MINUTE)).toBe(true);
      expect(state().showHidden).toBe(false);
    });

    it('never touches them when the preference is off', () => {
      useShowHiddenStore.setState({ autoHideMinutes: null });
      expect(pollUntil(START + 24 * 60 * MINUTE)).toBe(false);
      expect(state().showHidden).toBe(true);
    });

    it('arms the idle wait the moment the switch is turned on', () => {
      // The toggling tap is the last interaction: the capture listener saw it
      // while the switch was still off and ignored it, so the toggle itself
      // has to count as the first activity or a flip-and-walk-away never
      // expires.
      vi.useFakeTimers();
      try {
        vi.setSystemTime(START);
        useShowHiddenStore.setState({ showHidden: false, lastActiveAt: null });
        state().toggleShowHidden();
        expect(state().lastActiveAt).toBe(START);
        expect(pollUntil(START + 5 * MINUTE)).toBe(true);
        expect(state().showHidden).toBe(false);

        useShowHiddenStore.setState({ showHidden: false, lastActiveAt: null });
        state().setShowHidden(true);
        expect(state().lastActiveAt).toBe(START);
        // Turning it off leaves nothing armed.
        state().setShowHidden(false);
        expect(state().lastActiveAt).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it('starts the idle wait over when the app comes back', () => {
      state().noteBackgrounded(START);
      state().noteForegrounded(START + 1 * MINUTE);
      expect(state().showHidden, 'came back inside the wait').toBe(true);
      // Time spent away is not time spent idle in front of someone.
      expect(pollUntil(START + 5 * MINUTE)).toBe(false);
      expect(pollUntil(START + 6 * MINUTE)).toBe(true);
    });
  });

  describe('suspended without being told', () => {
    // The iOS app's web view can be frozen in the background without the page
    // hearing that it left, or hearing it only once it is back.
    it('hides them when the app comes back after the wait with no departure reported', () => {
      // The window focus or first touch on return reaches the store first.
      expect(state().noteForegrounded(START + 6 * MINUTE)).toBe(true);
      expect(state().showHidden).toBe(false);
    });

    it('measures a departure reported only on return from when the page was last seen', () => {
      state().noteBackgrounded(START + 6 * MINUTE);
      expect(state().noteForegrounded(START + 6 * MINUTE)).toBe(true);
      expect(state().showHidden).toBe(false);
    });

    it('keeps them showing after a silent absence inside the wait, and restarts the idle wait', () => {
      expect(state().noteForegrounded(START + 3 * MINUTE)).toBe(false);
      expect(state().showHidden).toBe(true);
      expect(pollUntil(START + 7 * MINUTE)).toBe(false);
      expect(pollUntil(START + 8 * MINUTE)).toBe(true);
    });

    it('reads the regular on-screen poll as presence, not as time away', () => {
      state().noteActivity(START);
      expect(pollUntil(START + 4 * MINUTE)).toBe(false);
      expect(state().showHidden).toBe(true);
    });
  });

  describe('after hiding them', () => {
    const activityWrites = (from: number) => {
      let writes = 0;
      const unsubscribe = useShowHiddenStore.subscribe(() => { writes += 1; });
      for (let i = 0; i < 100; i += 1) {
        state().noteForegrounded(from + i * 1000);
        state().noteActivity(from + i * 1000);
      }
      unsubscribe();
      return writes;
    };

    it('stops writing the store on every touch once an idle wait hid them', () => {
      expect(pollUntil(START + DEFAULT_AUTO_HIDE_MINUTES * MINUTE)).toBe(true);
      expect(activityWrites(START + 10 * MINUTE)).toBe(0);
    });

    it('stops writing the store on every touch once a zero wait hid them', () => {
      state().setAutoHideMinutes(0);
      expect(state().noteBackgrounded(START + MINUTE)).toBe(true);
      expect(activityWrites(START + 10 * MINUTE)).toBe(0);
    });

    it('stops writing the store on every touch once a return past the wait hid them', () => {
      state().noteBackgrounded(START);
      expect(state().noteForegrounded(START + 6 * MINUTE)).toBe(true);
      expect(activityWrites(START + 10 * MINUTE)).toBe(0);
    });
  });
});
