import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NodeTypes } from '@/api/types';
import { getNodeTypes } from '@/api/client/base';
import { isSelfValidatedInput, markSelfValidatedInputs, SELF_VALIDATED_KEY } from '@/utils/selfValidatedInputs';

// A loader whose VALIDATE_INPUTS takes model_name and ctx: ComfyUI skips its
// combo check for both, and the node accepts values outside the lists.
const types = (): NodeTypes => ({
  Loader: {
    input: {
      required: {
        model_name: [['a.gguf', 'b.gguf']],
        ctx: ['COMBO', { options: [4096, 8192] }],
        mode: [['fast', 'slow']],
      },
    },
    output: ['MODEL'], name: 'Loader', display_name: 'Loader', description: '', python_module: 'nodes', category: 'x',
  },
  AnyLoader: {
    input: { required: { ckpt: [['x.safetensors']] }, optional: { extra: [['y']] } },
    output: ['MODEL'], name: 'AnyLoader', display_name: 'AnyLoader', description: '', python_module: 'nodes', category: 'x',
  },
} as unknown as NodeTypes);

describe('markSelfValidatedInputs', () => {
  it('marks only the named inputs, keeping their options', () => {
    const marked = markSelfValidatedInputs(types(), { Loader: ['cls', 'model_name', 'ctx'] });
    const required = marked.Loader.input.required!;
    expect(required.model_name).toEqual([['a.gguf', 'b.gguf'], { [SELF_VALIDATED_KEY]: true }]);
    expect(required.ctx).toEqual(['COMBO', { options: [4096, 8192], [SELF_VALIDATED_KEY]: true }]);
    expect(isSelfValidatedInput(required.mode[1])).toBe(false);
  });

  it('marks every input, optional ones too, for a validate function with **kwargs', () => {
    const marked = markSelfValidatedInputs(types(), { AnyLoader: true });
    expect(isSelfValidatedInput(marked.AnyLoader.input.required!.ckpt[1])).toBe(true);
    expect(isSelfValidatedInput(marked.AnyLoader.input.optional!.extra[1])).toBe(true);
  });
});

describe('getNodeTypes', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('asks the backend which inputs each type validates itself and marks them', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/object_info') return new Response(JSON.stringify(types()));
      expect(url).toBe('/mobile/api/self-validated-inputs');
      expect(JSON.parse(String(init?.body))).toEqual({ types: ['Loader', 'AnyLoader'] });
      return new Response(JSON.stringify({ inputs: { Loader: ['cls', 'ctx'] } }));
    });
    vi.stubGlobal('fetch', fetchMock);
    const result = await getNodeTypes();
    expect(isSelfValidatedInput(result.Loader.input.required!.ctx[1])).toBe(true);
    expect(isSelfValidatedInput(result.Loader.input.required!.model_name[1])).toBe(false);
  });

  it('still returns the node types when the backend has no such route', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (url === '/api/object_info'
      ? new Response(JSON.stringify(types()))
      : new Response('not found', { status: 404 }))));
    const result = await getNodeTypes();
    expect(Object.keys(result)).toEqual(['Loader', 'AnyLoader']);
  });
});
