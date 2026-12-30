import { describe, expect, it } from 'vitest';
import { saveAsInitialName, savedWorkflowPath } from '../workflowMenuState';

describe('savedWorkflowPath', () => {
  it('names a file only for a workflow opened from or saved to one', () => {
    expect(savedWorkflowPath('folder/flow.json', false, 'user')).toBe('folder/flow.json');
    expect(savedWorkflowPath('Text to Image', false, 'template')).toBeNull();
    expect(savedWorkflowPath('flow.json', false, 'other')).toBeNull();
    expect(savedWorkflowPath('history-1.json', true, 'history')).toBeNull();
  });
});

describe('saveAsInitialName', () => {
  it.each([
    ['folder/flow.json', false, 'user', 'folder/flow.json'],
    ['Flux: Text to Image', false, 'template', 'Flux - Text to Image'],
    ['Example-Pack/first example', false, 'template', 'first example'],
    ['device.json', false, 'other', 'device'],
    ['Pasted workflow (12:00:00)', true, 'other', ''],
    [null, false, undefined, ''],
  ])('starts %s (placeholder: %s, %s) from "%s"', (filename, placeholder, source, expected) => {
    expect(saveAsInitialName(filename, placeholder, source)).toBe(expected);
  });
});
