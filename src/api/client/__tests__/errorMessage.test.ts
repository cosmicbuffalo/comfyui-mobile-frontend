import { describe, expect, it } from 'vitest';
import { responseErrorMessage } from '../errorMessage';

describe('responseErrorMessage', () => {
  it('leaves an unexpected server error to the caller to word', () => {
    expect(responseErrorMessage({ error: 'internal_error' })).toBeNull();
  });

  it('keeps a message the server worded', () => {
    expect(responseErrorMessage({ error: 'Destination not found' })).toBe('Destination not found');
  });
});
