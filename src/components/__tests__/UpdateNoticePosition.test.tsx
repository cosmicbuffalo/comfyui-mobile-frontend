import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { UpdateNotice } from '../UpdateNotice';
import { SubgraphBreadcrumb } from '../WorkflowPanel/SubgraphBreadcrumb';
import { useWorkflowStore } from '@/hooks/useWorkflow';

describe('the update banner', () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); });
  afterEach(async () => { await act(async () => { root.unmount(); }); host.remove(); });

  it('sits against the visible chrome, above the row the top bar keeps empty at a workflow\'s root', async () => {
    useWorkflowStore.setState({ scopeStack: [{ type: 'root' }] } as never);
    await act(async () => { root.render(<><SubgraphBreadcrumb /><UpdateNotice visible onDismiss={() => {}} /></>); });
    expect(document.documentElement.style.getPropertyValue('--top-bar-reserved')).toMatch(/px$/);
    expect(host.querySelector<HTMLElement>('.update-notice')!.style.top).toBe('calc(var(--top-bar-offset, 69px) - var(--top-bar-reserved, 0px))');
    await act(async () => { root.render(<UpdateNotice visible onDismiss={() => {}} />); });
    expect(document.documentElement.style.getPropertyValue('--top-bar-reserved')).toBe('');
  });
});
