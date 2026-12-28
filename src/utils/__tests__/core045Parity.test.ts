import { describe, expect, it } from 'vitest';
import type { NodeTypeDefinition, NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { buildDefaultConnectionInputs, buildDefaultWidgetValues, buildWorkflowPromptInputs, rebuildDynamicComboNode } from '../workflowInputs';
import { makeLocationPointer } from '../mobileLayout';

// Node schemas transcribed from ComfyUI 0.45.2 (comfy_extras/nodes_textgen.py and
// nodes_video.py), serialized the way comfy_api/latest/_io.py writes /object_info.
const autogrowNames = (type: string, name: string, count: number, extra: Record<string, unknown> = {}) => [
  'COMFY_AUTOGROW_V3',
  { template: { input: { required: { [name]: [type, extra] } }, names: Array.from({ length: count }, (_, i) => `${name}${i + 1}`), min: 0 } },
];
const codec = (supported: string[], extra: Record<string, unknown> = {}) => {
  const encoding = (crf: number, max: number) => ({ required: {}, optional: { encoding: ['COMFY_DYNAMICCOMBO_V3', { display_name: 'encoding mode', options: [
    { key: 'auto', inputs: {} },
    { key: 're-encode', inputs: { required: { crf: ['FLOAT', { default: crf, min: 0, max, step: 1 }] } } },
  ] }] } });
  const options = [
    ...(supported.includes('auto') ? [{ key: 'auto', inputs: {} }] : []),
    ...(supported.includes('h264') ? [{ key: 'h264', inputs: encoding(18, 51) }] : []),
    ...(supported.includes('av1') ? [{ key: 'av1', inputs: encoding(24, 63) }] : []),
    ...(supported.includes('prores') ? [{ key: 'prores', inputs: {} }] : []),
  ];
  return ['COMFY_DYNAMICCOMBO_V3', { options, ...extra }];
};
const types = {
  TextGenerateV2: {
    name: 'TextGenerateV2', display_name: 'Generate Text', description: '', python_module: 'comfy_extras.nodes_textgen', category: 'text',
    input: {
      required: {
        clip: ['CLIP', {}],
        prompt: ['STRING', { multiline: true, dynamicPrompts: true, default: '' }],
        max_length: ['INT', { default: 512, min: 1, max: 32768 }],
        sampling_mode: ['COMFY_DYNAMICCOMBO_V3', { display_name: 'Sampling Mode', options: [
          { key: 'on', inputs: { required: {
            temperature: ['FLOAT', { default: 0.7, min: 0.01, max: 2, step: 0.000001 }],
            top_k: ['INT', { default: 64, min: 0, max: 1000 }],
            top_p: ['FLOAT', { default: 0.95, min: 0, max: 1, step: 0.01 }],
            min_p: ['FLOAT', { default: 0.05, min: 0, max: 1, step: 0.01 }],
            repetition_penalty: ['FLOAT', { default: 1.05, min: 0, max: 5, step: 0.01 }],
            presence_penalty: ['FLOAT', { default: 0, min: 0, max: 5, step: 0.01 }],
            seed: ['INT', { default: 0, min: 0, max: 18446744073709552000 }],
          } } },
          { key: 'off', inputs: {} },
        ] }],
      },
      optional: {
        images: autogrowNames('IMAGE', 'image', 50),
        videos: autogrowNames('IMAGE', 'video', 100),
        audios: autogrowNames('AUDIO', 'audio', 100),
        thinking: ['BOOLEAN', { default: false }],
        use_default_template: ['BOOLEAN', { default: true, advanced: true }],
        mtp: [['auto', 'off', '2', '3', '4', '5', 'tree2s1', 'tree2s2', 'tree3s1', 'tree4s1m8'], { default: 'auto' }],
        system_prompt: ['STRING', { forceInput: true }],
      },
    },
    input_order: { required: ['clip', 'prompt', 'max_length', 'sampling_mode'], optional: ['images', 'videos', 'audios', 'thinking', 'use_default_template', 'mtp', 'system_prompt'] },
    output: ['STRING', 'STRING'], output_name: ['generated_text', 'thinking'],
  },
  SaveVideo: {
    name: 'SaveVideo', display_name: 'Save Video', description: '', python_module: 'comfy_extras.nodes_video', category: 'video', output_node: true,
    input: {
      required: {
        video: ['VIDEO', {}],
        filename_prefix: ['STRING', { default: 'video/ComfyUI' }],
        format: ['COMFY_DYNAMICCOMBO_V3', { options: [
          { key: 'auto', inputs: { required: { codec: codec(['auto', 'h264', 'av1', 'prores']) } } },
          { key: 'mp4', inputs: { required: { codec: codec(['auto', 'h264', 'av1']) } } },
          { key: 'mkv', inputs: { required: { codec: codec(['auto', 'h264', 'av1', 'prores']) } } },
          { key: 'webm', inputs: { required: { codec: codec(['auto', 'av1']) } } },
          { key: 'mov', inputs: { required: { codec: codec(['prores']) } } },
        ] }],
      },
      optional: { codec: codec(['auto', 'h264', 'av1', 'prores'], { hidden: true }) },
      hidden: { prompt: 'PROMPT', extra_pnginfo: 'EXTRA_PNGINFO' },
    },
    input_order: { required: ['video', 'filename_prefix', 'format'], optional: ['codec'] },
    output: ['VIDEO'], output_name: ['video'],
  },
  CreateVideo: {
    name: 'CreateVideo', display_name: 'Create Video', description: '', python_module: 'comfy_extras.nodes_video', category: 'video',
    input: {
      required: { images: ['IMAGE', {}], fps: ['FLOAT', { default: 30, min: 1, max: 120, step: 1 }] },
      optional: {
        audio: ['AUDIO', {}],
        bit_depth: [['auto', 8, 10], { default: 'auto' }],
        color_space: [['sRGB', 'HDR', 'HDR PQ'], { default: 'sRGB' }],
        chroma_subsampling: [['auto', '444', '422', '420', 'none'], { default: 'auto' }],
        codec: [['none', 'auto', 'h264', 'av1', 'prores'], { default: 'none', advanced: true }],
      },
    },
    input_order: { required: ['images', 'fps'], optional: ['audio', 'bit_depth', 'color_space', 'chroma_subsampling', 'codec'] },
    output: ['VIDEO'],
  },
} as unknown as NodeTypes;

const key = (id: number) => makeLocationPointer({ type: 'node', nodeId: id, subgraphId: null });
const node = (type: string, id = 1): WorkflowNode => ({ id, itemKey: key(id), type, pos: [0, 0], size: [300, 300], order: 0, flags: {}, mode: 0, properties: {},
  widgets_values: buildDefaultWidgetValues(types[type]), inputs: buildDefaultConnectionInputs(types[type]).map((input) => ({ ...input, link: null })),
  outputs: types[type].output.map((outputType, i) => ({ name: types[type].output_name?.[i] ?? outputType, type: outputType, links: [] })),
});
const workflow = (nodes: WorkflowNode[]): Workflow => ({ nodes, links: [], last_node_id: 2, last_link_id: 0, config: {}, extra: {}, groups: [], version: 0.4 });
const prompt = (n: WorkflowNode) => buildWorkflowPromptInputs(workflow([n]), types, n, n.type, new Set([n.id]), null);

describe('ComfyUI 0.45 input schemas', () => {
  it('creates TextGenerateV2 with one socket per zero-minimum named group and its sampling widgets in stock order', () => {
    const n = node('TextGenerateV2');
    expect(n.inputs.filter((input) => !input.widget).map((input) => [input.name, input.type])).toEqual([
      ['clip', 'CLIP'],
      ['images', 'COMFY_AUTOGROW_V3'], ['images.image1', 'IMAGE'],
      ['videos', 'COMFY_AUTOGROW_V3'], ['videos.video1', 'IMAGE'],
      ['audios', 'COMFY_AUTOGROW_V3'], ['audios.audio1', 'AUDIO'],
      ['system_prompt', 'STRING'],
    ]);
    expect(n.widgets_values).toEqual(['', 512, 'on', 0.7, 64, 0.95, 0.05, 1.05, 0, 0, false, true, 'auto']);
    expect(prompt(n)).toEqual({
      prompt: '', max_length: 512, sampling_mode: 'on',
      'sampling_mode.temperature': 0.7, 'sampling_mode.top_k': 64, 'sampling_mode.top_p': 0.95, 'sampling_mode.min_p': 0.05,
      'sampling_mode.repetition_penalty': 1.05, 'sampling_mode.presence_penalty': 0, 'sampling_mode.seed': 0,
      thinking: false, use_default_template: true, mtp: 'auto',
    });
  });

  it('switches SaveVideo to the MOV container with its only codec, ProRes', () => {
    const n = node('SaveVideo');
    expect(prompt(n)).toMatchObject({ format: 'auto', 'format.codec': 'auto' });
    const formatDef = (types.SaveVideo.input.required!.format as unknown) as [string, Record<string, unknown>];
    const mov = rebuildDynamicComboNode(n, types.SaveVideo as NodeTypeDefinition, 'format', formatDef, 1, 'mov')!;
    const inputs = prompt(mov.node);
    expect(inputs).toMatchObject({ filename_prefix: 'video/ComfyUI', format: 'mov', 'format.codec': 'prores' });
    expect(Object.keys(inputs).filter((name) => name.startsWith('format.codec.'))).toEqual([]);
  });

  it('reads a CreateVideo saved before chroma_subsampling positionally, as stock does', () => {
    // 0.45 inserts chroma_subsampling before codec; stock assigns saved values by
    // position, so the old codec value lands in chroma_subsampling (0.45.2 added
    // "none" to its options for exactly this) and codec keeps its default.
    const n = { ...node('CreateVideo'), widgets_values: [24, 'auto', 'sRGB', 'none'] };
    expect(prompt(n)).toEqual({ fps: 24, bit_depth: 'auto', color_space: 'sRGB', chroma_subsampling: 'none', codec: 'none' });
  });
});
