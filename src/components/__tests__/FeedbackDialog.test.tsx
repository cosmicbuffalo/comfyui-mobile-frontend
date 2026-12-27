import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useFeedbackFollowsStore } from '@/hooks/useFeedbackFollows';
import { FEEDBACK_ENDPOINT } from '@/utils/feedbackApi';
import { FeedbackDialog } from '../AppMenu/FeedbackDialog';
import { FeedbackHistoryPanel } from '../AppMenu/FeedbackHistoryPanel';

vi.mock('@/hooks/useAnyMediaViewerOpen', () => ({ useAnyMediaViewerOpen: () => false }));

let root: Root;

beforeEach(() => {
  root = createRoot(document.createElement('div'));
});

afterEach(async () => {
  await act(async () => root.unmount());
  useFeedbackFollowsStore.setState({ follows: [], statuses: {} });
  vi.unstubAllGlobals();
});

function typeText(field: HTMLInputElement | HTMLTextAreaElement, text: string) {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, text);
  field.dispatchEvent(new Event('input', { bubbles: true }));
}

function clickButton(label: string) {
  Array.from(document.querySelectorAll('button')).find((b) => b.textContent === label)!.click();
}

it('forgets a newly issued token in the browser if saving the follow fails', async () => {
  const grant = { number: 7, url: 'https://github.com/a/b/issues/7', secret: 'new-token', canReply: true };
  const fetchMock = vi.fn()
    .mockResolvedValueOnce({ ok: true, status: 200, json: async () => grant })
    .mockResolvedValueOnce({ ok: false, status: 500 })
    .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ ok: true }) });
  vi.stubGlobal('fetch', fetchMock);
  await act(async () => root.render(<FeedbackDialog systemStats={null} workflow={null} onClose={vi.fn()} />));
  await act(async () => {
    typeText(document.querySelector<HTMLInputElement>('input[placeholder="Short summary"]')!, 'Issue');
    typeText(document.querySelector('textarea')!, 'Something went wrong');
  });
  await act(async () => clickButton('Send'));

  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
    FEEDBACK_ENDPOINT, '/mobile/api/feedback/follows', `${FEEDBACK_ENDPOINT}/forget`,
  ]);
  expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
    number: 7, title: 'Issue', replyToken: 'new-token', canReply: true,
  });
  expect(JSON.parse(fetchMock.mock.calls[2][1].body)).toEqual({ number: 7, secret: 'new-token' });
  expect(document.body.textContent).toContain('Thanks for the feedback!');
  expect(document.body.textContent).not.toContain('new-token');
  expect(useFeedbackFollowsStore.getState().follows).toEqual([]);
});

it('keeps the follow and offers a retry when the server cannot forget it', async () => {
  const fetchMock = vi.fn()
    .mockResolvedValueOnce({ ok: false, status: 502 })
    .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ follows: [] }) });
  vi.stubGlobal('fetch', fetchMock);
  useFeedbackFollowsStore.setState({ follows: [{ number: 7, title: 'Issue', canReply: true, followedAt: 1, seenAt: 1 }] });
  await act(async () => root.render(<FeedbackHistoryPanel systemStats={null} workflow={null} onClose={vi.fn()} />));
  await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Stop following"]')!.click());
  await act(async () => clickButton('Stop following'));
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("Couldn't stop following");
  expect(useFeedbackFollowsStore.getState().follows).toHaveLength(1);
  await act(async () => clickButton('Stop following'));
  expect(document.querySelector('[role="alert"]')).toBeNull();
  expect(useFeedbackFollowsStore.getState().follows).toEqual([]);
  expect(fetchMock.mock.calls).toEqual([
    ['/mobile/api/feedback/follows/7', { method: 'DELETE' }],
    ['/mobile/api/feedback/follows/7', { method: 'DELETE' }],
  ]);
});
