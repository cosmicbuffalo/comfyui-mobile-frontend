import { afterEach, describe, it, expect } from 'vitest';
import { buildPromptFromWorkflow } from '../buildPromptFromWorkflow';
import { getWidgetDefinitions } from '../widgetDefinitions';
import { buildDefaultWidgetValues } from '../workflowInputs';
import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { clearLiveWidgetOrder, setLiveWidgetOrder } from '@/utils/workflowInputs/widgetOrders';

function makeNode(id: number, type: string, overrides?: Partial<WorkflowNode>): WorkflowNode {
  return {
    id,
    type,
    pos: [0, 0],
    size: [200, 100],
    flags: {},
    order: 0,
    mode: 0,
    inputs: [],
    outputs: [],
    properties: {},
    widgets_values: [],
    ...overrides,
  };
}

// A minimal but realistic graph: LoadImage -> SaveImage.
function makeWorkflow(imageValue: string): Workflow {
  return {
    last_node_id: 2,
    last_link_id: 1,
    nodes: [
      makeNode(1, 'LoadImage', {
        outputs: [{ name: 'IMAGE', type: 'IMAGE', links: [1] }],
        widgets_values: [imageValue],
      }),
      makeNode(2, 'SaveImage', {
        inputs: [{ name: 'images', type: 'IMAGE', link: 1 }],
        widgets_values: ['ComfyUI'],
      }),
    ],
    links: [[1, 1, 0, 2, 0, 'IMAGE']],
    groups: [],
    config: {},
    version: 1,
  };
}

const nodeTypes: NodeTypes = {
  LoadImage: {
    input: {
      required: {
        // Combo of available input files; both candidate values are valid members
        // so normalization keeps whichever is set.
        image: [['my.png', 'other.png'], {}],
      },
    },
    input_order: { required: ['image'], optional: [] },
    output: ['IMAGE', 'MASK'],
    output_name: ['IMAGE', 'MASK'],
    name: 'LoadImage',
    display_name: 'Load Image',
    description: '',
    python_module: '',
    category: '',
  },
  SaveImage: {
    input: {
      required: {
        images: ['IMAGE', {}],
        filename_prefix: ['STRING', { default: 'ComfyUI' }],
      },
    },
    input_order: { required: ['images', 'filename_prefix'], optional: [] },
    output: [],
    output_name: [],
    name: 'SaveImage',
    display_name: 'Save Image',
    description: '',
    python_module: '',
    category: '',
  },
};

describe('buildPromptFromWorkflow', () => {
  it.each(['STRING', 'MODEL', 'CLIP', 'IMAGE', 'AUDIO', 'INT'])(
    'applies a GetNode mode before virtual lookup for %s', (type) => {
      const source = makeNode(1, 'Source', {
        outputs: [{ name: type, type, links: [1] }],
      });
      const setter = makeNode(2, 'SetNode', {
        inputs: [{ name: type, type, link: 1 }], widgets_values: ['channel'],
      });
      const getter = makeNode(3, 'GetNode', {
        outputs: [{ name: type, type, links: [2] }], widgets_values: ['channel'],
      });
      const consumer = makeNode(4, 'Consumer', {
        inputs: [{ name: 'value', type, link: 2, ...(type === 'INT' ? { widget: { name: 'value' } } : {}) }],
        widgets_values: type === 'INT' ? [1] : [],
      });
      const workflow: Workflow = {
        ...makeWorkflow('my.png'), nodes: [source, setter, getter, consumer],
        links: [[1, 1, 0, 2, 0, type], [2, 3, 0, 4, 0, type]],
      };
      const types: NodeTypes = {
        Source: { ...nodeTypes.SaveImage, name: 'Source', input: { required: {} } },
        Consumer: { ...nodeTypes.SaveImage, name: 'Consumer', input: { required: { value: [type, type === 'STRING' ? { forceInput: true } : {}] } }, input_order: { required: ['value'] } },
      };
      for (const mode of [0, 2, 4]) {
        getter.mode = mode;
        expect(buildPromptFromWorkflow(workflow, types)['4']).toEqual({
          class_type: 'Consumer', _meta: expect.anything(),
          inputs: mode === 0 ? { value: ['1', 0] } : type === 'INT' ? { value: 1 } : {},
        });
      }
    },
  );

  it('converts a workflow into the ComfyUI prompt map', () => {
    const prompt = buildPromptFromWorkflow(makeWorkflow('my.png'), nodeTypes) as Record<
      string,
      { class_type: string; inputs: Record<string, unknown> }
    >;

    expect(prompt['1']).toEqual({
      class_type: 'LoadImage',
      _meta: expect.anything(),
      inputs: { image: 'my.png' },
    });
    expect(prompt['2'].class_type).toBe('SaveImage');
    // Connected input becomes a [sourceKey, slot] tuple; widget stays inline.
    expect(prompt['2'].inputs.images).toEqual(['1', 0]);
    expect(prompt['2'].inputs.filename_prefix).toBe('ComfyUI');
  });

  it('swapping the LoadImage widget changes only that node input', () => {
    const before = buildPromptFromWorkflow(makeWorkflow('my.png'), nodeTypes) as Record<
      string,
      { inputs: Record<string, unknown> }
    >;
    const after = buildPromptFromWorkflow(makeWorkflow('other.png'), nodeTypes) as Record<
      string,
      { inputs: Record<string, unknown> }
    >;

    expect(before['1'].inputs.image).toBe('my.png');
    expect(after['1'].inputs.image).toBe('other.png');
    // The downstream SaveImage node is untouched by the image swap.
    expect(after['2']).toEqual(before['2']);
  });

  it('carries a root Use Everywhere broadcast through an unconnected placeholder input', () => {
    // 1 LoadImage → 2 Anything Everywhere; placeholder 3's `images` is
    // unconnected and feeds inner SaveImage 11. UE links the placeholder at
    // queue time, so the inner node receives the image.
    const wf: Workflow = {
      ...makeWorkflow('my.png'),
      last_node_id: 3,
      last_link_id: 5,
      nodes: [
        makeNode(1, 'LoadImage', { outputs: [{ name: 'IMAGE', type: 'IMAGE', links: [1] }], widgets_values: ['my.png'] }),
        makeNode(2, 'Anything Everywhere', { inputs: [{ name: 'anything', type: '*', link: 1 }] }),
        makeNode(3, 'sg', { inputs: [{ name: 'images', type: 'IMAGE', link: null }] }),
      ],
      links: [[1, 1, 0, 2, 0, 'IMAGE']],
      definitions: {
        subgraphs: [{
          id: 'sg',
          name: 'Save',
          inputs: [{ id: 'a', name: 'images', type: 'IMAGE', linkIds: [5] }],
          outputs: [],
          nodes: [makeNode(11, 'SaveImage', { inputs: [{ name: 'images', type: 'IMAGE', link: 5 }], widgets_values: ['ComfyUI'] })],
          links: [{ id: 5, origin_id: -10, origin_slot: 0, target_id: 11, target_slot: 0, type: 'IMAGE' }],
        }],
      },
    };
    const prompt = buildPromptFromWorkflow(wf, nodeTypes) as Record<string, { inputs: Record<string, unknown> }>;
    expect(prompt['3:11'].inputs.images).toEqual(['1', 0]);
  });
});

describe('Custom Combo', () => {
  it('sends its option widgets and the index of the choice among them, as stock does', () => {
    const wf = makeWorkflow('my.png');
    wf.nodes.push(makeNode(3, 'CustomCombo', { widgets_values: ['22', 0, '5', '22', '39', ''] }));
    const types: NodeTypes = {
      ...nodeTypes,
      CustomCombo: { ...nodeTypes.SaveImage, name: 'CustomCombo', output_node: false, input: { required: { choice: ['COMBO', { options: [] }] } }, input_order: { required: ['choice'], optional: [] } },
    };
    expect((buildPromptFromWorkflow(wf, types)['3'] as { inputs: Record<string, unknown> }).inputs).toEqual({ choice: '22', option1: '5', option2: '22', option3: '39', option4: '', index: 1 });
  });
});

describe('inert nodes (mute / bypass)', () => {
  // ComfyUI's graphToPrompt skips both LGraphEventMode.NEVER (2) and BYPASS (4)
  // before serializing, and a muted node produces no output for consumers.
  function makeGraph(loaderMode: number): Workflow {
    const wf = makeWorkflow('my.png');
    wf.nodes[0].mode = loaderMode;
    return wf;
  }

  it('drops a muted node and the input that consumed it', () => {
    const prompt = buildPromptFromWorkflow(makeGraph(2), nodeTypes) as Record<
      string,
      { inputs: Record<string, unknown> }
    >;

    expect(prompt['1']).toBeUndefined();
    expect(prompt['2']).toBeDefined();
    expect(prompt['2'].inputs.images).toBeUndefined();
  });

  it('drops a bypassed node the same way', () => {
    const prompt = buildPromptFromWorkflow(makeGraph(4), nodeTypes) as Record<string, unknown>;

    expect(prompt['1']).toBeUndefined();
    expect(prompt['2']).toBeDefined();
  });

  it('keeps an active node', () => {
    const prompt = buildPromptFromWorkflow(makeGraph(0), nodeTypes) as Record<
      string,
      { inputs: Record<string, unknown> }
    >;

    expect(prompt['1']).toBeDefined();
    expect(prompt['2'].inputs.images).toEqual(['1', 0]);
  });
});

describe('widget values stock sends but a saved workflow does not hold', () => {
  const compareTypes: NodeTypes = {
    ...nodeTypes,
    ImageCompare: {
      input: {
        required: { compare_view: ['IMAGECOMPARE', { socketless: true }] },
        optional: { image_a: ['IMAGE', {}], image_b: ['IMAGE', {}] },
      },
      input_order: { required: ['compare_view'], optional: ['image_a', 'image_b'] },
      output: [],
      output_name: [],
      name: 'ImageCompare',
      display_name: 'Compare Images',
      description: '',
      python_module: '',
      category: '',
    },
    MultiPick: {
      input: {
        required: {
          parts: ['EASY_COMBO', { options: [{ label: 'A', value: 0 }, { label: 'B', value: 1 }], multi_select: {} }],
        },
      },
      input_order: { required: ['parts'], optional: [] },
      output: [],
      output_name: [],
      name: 'MultiPick',
      display_name: 'Multi Pick',
      description: '',
      python_module: '',
      category: '',
    },
  } as NodeTypes;

  // Shaped like the official templates: stock never saves compare_view, so the
  // node's widgets_values is empty.
  function compareWorkflow(): Workflow {
    const base = makeWorkflow('my.png');
    return {
      ...base,
      last_node_id: 3,
      last_link_id: 2,
      nodes: [
        { ...base.nodes[0], outputs: [{ name: 'IMAGE', type: 'IMAGE', links: [1, 2] }] },
        base.nodes[1],
        makeNode(3, 'ImageCompare', {
          inputs: [
            { name: 'image_a', type: 'IMAGE', link: 2 },
            { name: 'image_b', type: 'IMAGE', link: null },
          ],
          widgets_values: [],
        }),
      ],
      links: [...base.links, [2, 1, 0, 3, 0, 'IMAGE']],
    };
  }

  it('sends ImageCompare\'s required compare_view with the value stock starts it at', () => {
    const prompt = buildPromptFromWorkflow(compareWorkflow(), compareTypes) as Record<string, { inputs: Record<string, unknown> }>;
    // Without it the backend rejects the whole output: "Required input is
    // missing: compare_view".
    expect(prompt['3'].inputs).toEqual({ image_a: ['1', 0], compare_view: { __value__: ['', ''] } });
  });

  it('wraps a list widget value so it is not read as a link', () => {
    const workflow: Workflow = {
      ...makeWorkflow('my.png'),
      nodes: [makeNode(5, 'MultiPick', { widgets_values: [[0, 1]] })],
      links: [],
    };
    const prompt = buildPromptFromWorkflow(workflow, compareTypes) as Record<string, { inputs: Record<string, unknown> }>;
    expect(prompt['5'].inputs.parts).toEqual({ __value__: [0, 1] });
  });

  it('leaves real links as bare [node, slot] pairs', () => {
    const prompt = buildPromptFromWorkflow(compareWorkflow(), compareTypes) as Record<string, { inputs: Record<string, unknown> }>;
    expect(prompt['2'].inputs.images).toEqual(['1', 0]);
  });

  it('gives the unsaved widget no widgets_values slot, so later widgets keep theirs', () => {
    // Stock sets `widget.serialize = false`, so a widget declared after
    // compare_view sits at index 0 of a stock-saved node.
    const types = {
      ...compareTypes,
      CompareWithStrength: {
        ...compareTypes.ImageCompare,
        input: {
          required: {
            compare_view: ['IMAGECOMPARE', { socketless: true }],
            strength: ['FLOAT', { default: 1 }],
          },
        },
        input_order: { required: ['compare_view', 'strength'], optional: [] },
        name: 'CompareWithStrength',
      },
    } as NodeTypes;
    const node = makeNode(7, 'CompareWithStrength', { widgets_values: [0.25] });

    const defs = getWidgetDefinitions(types, node);
    expect(defs.map((d) => [d.name, d.widgetIndex, d.value])).toEqual([['strength', 0, 0.25]]);
    expect(buildDefaultWidgetValues(types.CompareWithStrength)).toEqual([1]);

    const workflow: Workflow = { ...makeWorkflow('my.png'), nodes: [node], links: [] };
    const prompt = buildPromptFromWorkflow(workflow, types) as Record<string, { inputs: Record<string, unknown> }>;
    expect(prompt['7'].inputs).toEqual({ compare_view: { __value__: ['', ''] }, strength: 0.25 });
  });
});

describe('DenoRTXVFXVideoFinisher leading placeholder slot', () => {
  const finisherTypes: NodeTypes = {
    ...nodeTypes,
    DenoRTXVFXVideoFinisher: {
      ...nodeTypes.SaveImage,
      name: 'DenoRTXVFXVideoFinisher',
      input: {
        required: {
          images: ['IMAGE', {}],
          first_pass: [['Off', 'Denoise', 'Deblur'], { default: 'Deblur' }],
          first_quality: [['Low', 'Medium', 'High', 'Ultra'], { default: 'Ultra' }],
          upscale_pass: [['Off', 'VSR', 'High Bitrate'], { default: 'High Bitrate' }],
          upscale_quality: [['Low', 'Medium', 'High', 'Ultra'], { default: 'High' }],
          resize_type: [['Keep Ratio', 'Manual', 'Preset Ratio', 'Scale', 'Same Size'], { default: 'Keep Ratio' }],
          scale: ['FLOAT', { default: 2.0 }],
          megapixels: ['FLOAT', { default: 4.0 }],
          width: ['INT', { default: 3840 }],
          height: ['INT', { default: 2160 }],
          divisible_by: [['1', '8', '16', '32', '64', '128'], { default: '1' }],
          ratio_preset: [['16:9', '9:16', '1:1'], { default: '16:9' }],
          resize_method: [['Center Crop (Fill)', 'Fit (Letterbox/Pillarbox)'], { default: 'Center Crop (Fill)' }],
        },
      },
      input_order: {
        required: [
          'images', 'first_pass', 'first_quality', 'upscale_pass', 'upscale_quality', 'resize_type',
          'scale', 'megapixels', 'width', 'height', 'divisible_by', 'ratio_preset', 'resize_method',
        ],
      },
    },
  };

  // Captured from a live stock queue: ensureControlPanel's DOM widget
  // (rtx_finisher_controls, serialize: false in the JS) still reserves
  // widgets_values[0] as an empty placeholder, shifting every backend field
  // one slot later.
  function finisherWorkflow(): Workflow {
    const base = makeWorkflow('my.png');
    return {
      ...base,
      nodes: [
        base.nodes[0],
        makeNode(3, 'DenoRTXVFXVideoFinisher', {
          itemKey: 'root/node:3',
          inputs: [{ name: 'images', type: 'IMAGE', link: 1 }],
          widgets_values: ['', 'Deblur', 'Ultra', 'High Bitrate', 'High', 'Keep Ratio', 2, 4, 256, 256, '1', '16:9', 'Center Crop (Fill)'],
        }),
      ],
      links: [[1, 1, 0, 3, 0, 'IMAGE']],
    };
  }

  afterEach(() => clearLiveWidgetOrder());

  it('reads each field from its shifted slot, matching the stock-captured prompt', () => {
    // As the extension host reads it off the node.
    setLiveWidgetOrder('root/node:3', 'DenoRTXVFXVideoFinisher', [null, ...Object.keys(finisherTypes.DenoRTXVFXVideoFinisher.input!.required!)].filter((name) => name !== 'images'));
    const prompt = buildPromptFromWorkflow(finisherWorkflow(), finisherTypes) as Record<string, { inputs: Record<string, unknown> }>;
    expect(prompt['3'].inputs).toEqual({
      first_pass: 'Deblur',
      first_quality: 'Ultra',
      upscale_pass: 'High Bitrate',
      upscale_quality: 'High',
      resize_type: 'Keep Ratio',
      scale: 2,
      megapixels: 4,
      width: 256,
      height: 256,
      divisible_by: '1',
      ratio_preset: '16:9',
      resize_method: 'Center Crop (Fill)',
      images: ['1', 0],
    });
  });

  it('falls back to positional slots for a workflow saved before the control panel existed', () => {
    const wf = finisherWorkflow();
    (wf.nodes[1].widgets_values as unknown[]).shift();
    const prompt = buildPromptFromWorkflow(wf, finisherTypes) as Record<string, { inputs: Record<string, unknown> }>;
    expect(prompt['3'].inputs).toMatchObject({ first_pass: 'Deblur', scale: 2, width: 256 });
  });
});

describe('a node typed by a display name', () => {
  it('is sent with no class_type, as a node LiteGraph has no class for', () => {
    const wf = makeWorkflow('my.png');
    wf.nodes[0] = { ...wf.nodes[0], type: 'Load Image Display' };
    const types: NodeTypes = { ...nodeTypes, LoadImage: { ...nodeTypes.LoadImage, display_name: 'Load Image Display' } };
    const prompt = buildPromptFromWorkflow(wf, types) as Record<string, { class_type?: string; inputs: Record<string, unknown> }>;
    expect(prompt['1'].class_type).toBeUndefined();
    expect(prompt['1'].inputs.UNKNOWN).toBe('my.png');
  });
});
