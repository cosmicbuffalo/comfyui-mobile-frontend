import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Workflow } from '@/api/types';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { useWorkflowErrorsStore } from '@/hooks/useWorkflowErrors';
import { WorkflowTabline } from '../WorkflowTabline';

const wf = () => ({ last_node_id: 0, last_link_id: 0, nodes: [], links: [], groups: [], config: {}, version: 1 }) as unknown as Workflow;
const nodeError = [{ type: 't', message: 'm', details: 'd' }];

describe('the error marker on a background workflow tab', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const active = wf();
    const parked = wf();
    useWorkflowStore.setState({
      workflow: active, originalWorkflow: active,
      sessions: [{ id: 'a' }, { id: 'b' }] as never, activeSessionId: 'a',
      parkedSessions: { b: { workflow: parked, originalWorkflow: parked } as never },
      promptToSession: {},
    });
    useWorkflowErrorsStore.setState({ sessionErrors: {}, sessionNodeErrors: {} });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  const markers = () => container.querySelectorAll('[role="img"][aria-label*="errored"]').length;

  it('shows no marker when the parked tab has no error', async () => {
    await act(async () => root.render(<WorkflowTabline />));
    expect(markers()).toBe(0);
  });

  it('shows a marker for a parked tab that holds only validation errors from a partial accept', async () => {
    useWorkflowErrorsStore.setState({ sessionNodeErrors: { b: { errors: { '1': nodeError }, byItemKey: {} } } });
    await act(async () => root.render(<WorkflowTabline />));
    expect(markers()).toBe(1);
  });

  it('shows a marker for a parked tab that holds a run failure', async () => {
    useWorkflowErrorsStore.setState({ sessionErrors: { b: 'failed' } });
    await act(async () => root.render(<WorkflowTabline />));
    expect(markers()).toBe(1);
  });
});
