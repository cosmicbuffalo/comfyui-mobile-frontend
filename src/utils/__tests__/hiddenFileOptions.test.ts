import { describe, expect, it } from 'vitest';
import { withoutHiddenFileOptions } from '@/utils/hiddenFileOptions';
import { buildDefaultWidgetValues } from '@/utils/workflowInputs';

describe('withoutHiddenFileOptions', () => {
  const typeDef = {
    name: 'Loader',
    input: {
      required: {
        image: [['secret.png', 'open.png'], { image_upload: true, mobile_hidden_options: ['secret.png'] }],
        mode: [['a', 'b']],
      },
      optional: {
        file: ['COMBO', { options: ['secret.bin', 'open.bin'], mobile_hidden_options: ['secret.bin'] }],
        count: ['INT', { default: 1 }],
      },
    },
  };

  it('leaves the marked options out of both dropdown shapes', () => {
    const { input } = withoutHiddenFileOptions(typeDef);
    expect(input.required.image[0]).toEqual(['open.png']);
    expect(input.required.mode).toBe(typeDef.input.required.mode);
    expect((input.optional.file[1] as { options: string[] }).options).toEqual(['open.bin']);
    expect(input.optional.count).toBe(typeDef.input.optional.count);
  });

  it('starts a new node on the first file that is not hidden', () => {
    const def = { name: 'Loader', input: { required: { image: typeDef.input.required.image } } } as never;
    expect(buildDefaultWidgetValues(def)[0]).toBe('secret.png');
    expect(buildDefaultWidgetValues(withoutHiddenFileOptions(def))[0]).toBe('open.png');
  });
});
