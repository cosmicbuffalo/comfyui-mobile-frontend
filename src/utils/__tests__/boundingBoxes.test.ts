import { describe, expect, it } from 'vitest';
import { readBoundingBoxOutput } from '@/utils/boundingBoxes';

describe('readBoundingBoxOutput', () => {
  it('reads the canvas size and the first background image', () => {
    const background = { filename: 'boxes.png', subfolder: '', type: 'temp' };
    expect(readBoundingBoxOutput({ dims: [800, 600], background_images: [background] })).toEqual({ dims: [800, 600], background });
  });
  it('drops dims that are not two positive numbers', () => {
    expect(readBoundingBoxOutput({ dims: [800, 0] })).toEqual({});
  });
});
