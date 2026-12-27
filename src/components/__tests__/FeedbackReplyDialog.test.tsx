import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { FeedbackReplyDialog } from '../FeedbackReplyDialog';

vi.mock('@/components/modals/Dialog', () => ({
  Dialog: ({ description, actions }: { description: React.ReactNode; actions: { label: string; onClick: () => void; disabled?: boolean }[] }) => (
    <div role="dialog">{description}{actions.map((a) => <button key={a.label} onClick={a.onClick} disabled={a.disabled}>{a.label}</button>)}</div>
  ),
}));

afterEach(() => vi.unstubAllGlobals());

it('sends replies through the server, shows a service error and retries without reading a token', async () => {
  const onSent = vi.fn();
  const fetchMock = vi.fn()
    .mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ error: 'issue_locked' }) })
    .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ url: 'https://github.com/a/b/issues/7#comment' }) });
  vi.stubGlobal('fetch', fetchMock);
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<FeedbackReplyDialog follow={{ number: 7, title: 't', canReply: true, followedAt: 1, seenAt: 1 }} onSent={onSent} onClose={vi.fn()} />));
    expect(fetchMock).not.toHaveBeenCalled();
    const textarea = container.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, 'A useful reply for this issue');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const send = () => Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Send')!.click();
    await act(async () => send());
    expect(fetchMock.mock.calls[0][0]).toBe('/mobile/api/feedback/follows/7/reply');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('issue is locked');
    expect(onSent).not.toHaveBeenCalled();
    await act(async () => send());
    expect(onSent).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('https://github.com/a/b/issues/7#comment');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [url, init] of fetchMock.mock.calls) {
      expect(url).toBe('/mobile/api/feedback/follows/7/reply');
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body)).toEqual({ body: 'A useful reply for this issue' });
    }
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
