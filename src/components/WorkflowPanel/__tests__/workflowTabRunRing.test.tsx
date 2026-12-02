import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ProgressRing } from '../WorkflowTabline';

function render(active: boolean) {
  const host = document.createElement('div');
  host.innerHTML = renderToStaticMarkup(<ProgressRing progress={40} active={active}>3</ProgressRing>);
  return host;
}

describe('the run count on a workflow tab', () => {
  it('sits in a gray ring while its runs are queued but not started', () => {
    const host = render(false);
    expect(host.textContent).toBe('3');
    expect(host.querySelector('.tab-run-ring-track')).not.toBeNull();
    expect(host.querySelector('.tab-run-ring-progress')).toBeNull();
  });

  it('adds the progress arc once a run is under way', () => {
    const host = render(true);
    expect(host.querySelector('.tab-run-ring-track')).not.toBeNull();
    expect(host.querySelector('.tab-run-ring-progress')).not.toBeNull();
  });
});
