import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  buildWorkflowPromptInputs,
  getNodeWidgetIndexMap,
  getWidgetValue,
  getWorkflowWidgetIndexMap,
  isWidgetInputType,
  isComboType,
  isV3ComboType,
  getComboOptions,
  getDefaultWidgetValue,
  getDynamicComboSubInputs,
  normalizeWidgetValue,
  normalizeComboValue,
  optionsAreFileLike,
  isValueCompatible,
  resolveComboOption,
  resolveSource,
} from '../workflowInputs';
import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { buildPromptFromWorkflow } from '../buildPromptFromWorkflow';
import { sentComboValue } from '../workflowInputs/comboValues';

// ComfyUI seed inputs declare max = 2^64; computed (not a literal) because a
// 0xffffffffffffffff literal silently rounds to 2^64 in a float anyway.
const SEED_MAX = 2 ** 64;

afterEach(() => {
  vi.useRealTimers();
});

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

describe('getWidgetValue', () => {
  it('returns value by index from array widgets_values', () => {
    const node = makeNode(1, 'KSampler', { widgets_values: [42, 'euler', 20] });
    expect(getWidgetValue(node, 'seed', 0)).toBe(42);
    expect(getWidgetValue(node, 'sampler_name', 1)).toBe('euler');
    expect(getWidgetValue(node, 'steps', 2)).toBe(20);
  });

  it('returns undefined for out-of-bounds index', () => {
    const node = makeNode(1, 'KSampler', { widgets_values: [42] });
    expect(getWidgetValue(node, 'x', 5)).toBeUndefined();
    expect(getWidgetValue(node, 'x', -1)).toBeUndefined();
  });

  it('returns undefined when index is undefined', () => {
    const node = makeNode(1, 'KSampler', { widgets_values: [42] });
    expect(getWidgetValue(node, 'x', undefined)).toBeUndefined();
  });

  it('returns value by name from record widgets_values', () => {
    const node = makeNode(1, 'Custom', {
      widgets_values: { seed: 42, sampler: 'euler' } as unknown as Record<string, unknown>,
    });
    expect(getWidgetValue(node, 'seed', 0)).toBe(42);
    expect(getWidgetValue(node, 'sampler', 1)).toBe('euler');
  });

  it('handles VHS_VideoCombine save_image/save_output alias', () => {
    const node = makeNode(1, 'VHS_VideoCombine', {
      widgets_values: { save_output: true } as unknown as Record<string, unknown>,
    });
    expect(getWidgetValue(node, 'save_image', 0)).toBe(true);
  });
});

describe('getWorkflowWidgetIndexMap', () => {
  it('returns map from widget_idx_map', () => {
    const wf: Workflow = {
      last_node_id: 1,
      last_link_id: 0,
      nodes: [],
      links: [],
      groups: [],
      config: {},
      version: 1,
      widget_idx_map: { '1': { seed: 0, steps: 1 } },
    };
    expect(getWorkflowWidgetIndexMap(wf, 1)).toEqual({ seed: 0, steps: 1 });
  });

  it('falls back to extra.widget_idx_map', () => {
    const wf: Workflow = {
      last_node_id: 1,
      last_link_id: 0,
      nodes: [],
      links: [],
      groups: [],
      config: {},
      version: 1,
      extra: { widget_idx_map: { '1': { cfg: 2 } } },
    };
    expect(getWorkflowWidgetIndexMap(wf, 1)).toEqual({ cfg: 2 });
  });

  it('returns null when no map exists', () => {
    const wf: Workflow = {
      last_node_id: 1,
      last_link_id: 0,
      nodes: [],
      links: [],
      groups: [],
      config: {},
      version: 1,
    };
    expect(getWorkflowWidgetIndexMap(wf, 1)).toBeNull();
  });
});

describe('isWidgetInputType', () => {
  it('returns true for standard widget types', () => {
    expect(isWidgetInputType('INT')).toBe(true);
    expect(isWidgetInputType('FLOAT')).toBe(true);
    expect(isWidgetInputType('BOOLEAN')).toBe(true);
    expect(isWidgetInputType('STRING')).toBe(true);
  });

  it('is case-insensitive', () => {
    expect(isWidgetInputType('int')).toBe(true);
    expect(isWidgetInputType('Float')).toBe(true);
  });

  it('returns true for combo arrays', () => {
    expect(isWidgetInputType(['euler', 'ddim', 'dpm'])).toBe(true);
  });

  it('returns false for non-widget types', () => {
    expect(isWidgetInputType('MODEL')).toBe(false);
    expect(isWidgetInputType('LATENT')).toBe(false);
    expect(isWidgetInputType('CONDITIONING')).toBe(false);
  });
});

describe('isV3ComboType', () => {
  it('returns true for V3 combo type strings', () => {
    expect(isV3ComboType('COMBO')).toBe(true);
    expect(isV3ComboType('combo')).toBe(true);
    expect(isV3ComboType('COMFY_DYNAMICCOMBO_V3')).toBe(true);
    expect(isV3ComboType('EASY_COMBO')).toBe(true);
  });

  it('returns false for non-combo type strings', () => {
    expect(isV3ComboType('INT')).toBe(false);
    expect(isV3ComboType('STRING')).toBe(false);
    expect(isV3ComboType('MODEL')).toBe(false);
    expect(isV3ComboType('COMFY_MATCHTYPE_V3')).toBe(false);
    expect(isV3ComboType('COMFY_AUTOGROW_V3')).toBe(false);
  });

  it('returns false for arrays', () => {
    expect(isV3ComboType(['euler', 'ddim'])).toBe(false);
  });
});

describe('isComboType', () => {
  it('returns true for arrays', () => {
    expect(isComboType(['euler', 'ddim'])).toBe(true);
  });

  it('returns true for V3 combo type strings', () => {
    expect(isComboType('COMBO')).toBe(true);
    expect(isComboType('COMFY_DYNAMICCOMBO_V3')).toBe(true);
    expect(isComboType('EASY_COMBO')).toBe(true);
  });

  it('returns false for non-combo types', () => {
    expect(isComboType('INT')).toBe(false);
    expect(isComboType('MODEL')).toBe(false);
    expect(isComboType('COMFY_MATCHTYPE_V3')).toBe(false);
  });
});

describe('getComboOptions', () => {
  it('returns array directly for legacy array-typed combos', () => {
    expect(getComboOptions(['euler', 'ddim'])).toEqual(['euler', 'ddim']);
  });

  it('extracts options from COMBO type', () => {
    const opts = { options: ['a', 'b', 'c'] };
    expect(getComboOptions('COMBO', opts)).toEqual(['a', 'b', 'c']);
  });

  it('extracts key from COMFY_DYNAMICCOMBO_V3 options', () => {
    const opts = {
      options: [
        { key: 'scale dimensions', inputs: {} },
        { key: 'scale by multiplier', inputs: {} },
      ],
    };
    expect(getComboOptions('COMFY_DYNAMICCOMBO_V3', opts)).toEqual([
      'scale dimensions',
      'scale by multiplier',
    ]);
  });

  it('extracts value from EASY_COMBO options', () => {
    const opts = {
      options: [
        { label: 'Foo', value: 'foo' },
        { label: 'Bar', value: 'bar' },
      ],
    };
    expect(getComboOptions('EASY_COMBO', opts)).toEqual(['foo', 'bar']);
  });

  it('returns empty array when options is missing', () => {
    expect(getComboOptions('COMBO', {})).toEqual([]);
    expect(getComboOptions('COMBO', undefined)).toEqual([]);
  });
});

describe('getDynamicComboSubInputs', () => {
  it('returns sub-inputs for the selected DYNAMICCOMBO option', () => {
    const opts = {
      options: [
        {
          key: 'scale dimensions',
          inputs: {
            required: {
              width: ['INT', { default: 512, min: 0, max: 16384 }],
              height: ['INT', { default: 512, min: 0, max: 16384 }],
            },
            optional: {
              crop: ['COMBO', { options: ['disabled', 'center'] }],
            },
          },
        },
        {
          key: 'scale by multiplier',
          inputs: {
            required: {
              multiplier: ['FLOAT', { default: 1.0 }],
            },
          },
        },
      ],
    };
    const subInputs = getDynamicComboSubInputs('COMFY_DYNAMICCOMBO_V3', opts, 'scale dimensions', 'resize_type');
    expect(subInputs).toHaveLength(3);
    expect(subInputs[0].name).toBe('width');
    expect(subInputs[0].qualifiedName).toBe('resize_type.width');
    expect(subInputs[0].inputDef[0]).toBe('INT');
    expect(subInputs[1].name).toBe('height');
    expect(subInputs[1].qualifiedName).toBe('resize_type.height');
    expect(subInputs[2].name).toBe('crop');
    expect(subInputs[2].qualifiedName).toBe('resize_type.crop');
  });

  it('returns sub-inputs for the other option', () => {
    const opts = {
      options: [
        {
          key: 'scale dimensions',
          inputs: { required: { width: ['INT', {}] } },
        },
        {
          key: 'scale by multiplier',
          inputs: { required: { multiplier: ['FLOAT', { default: 1.0 }] } },
        },
      ],
    };
    const subInputs = getDynamicComboSubInputs('COMFY_DYNAMICCOMBO_V3', opts, 'scale by multiplier', 'resize_type');
    expect(subInputs).toHaveLength(1);
    expect(subInputs[0].name).toBe('multiplier');
    expect(subInputs[0].qualifiedName).toBe('resize_type.multiplier');
  });

  it('returns empty array for non-DYNAMICCOMBO types', () => {
    expect(getDynamicComboSubInputs('COMBO', { options: ['a', 'b'] }, 'a')).toEqual([]);
    expect(getDynamicComboSubInputs(['a', 'b'], undefined, 'a')).toEqual([]);
  });

  it('returns empty array when selected value does not match any option', () => {
    const opts = {
      options: [
        { key: 'option1', inputs: { required: { x: ['INT', {}] } } },
      ],
    };
    expect(getDynamicComboSubInputs('COMFY_DYNAMICCOMBO_V3', opts, 'nonexistent')).toEqual([]);
  });
});

describe('normalizeWidgetValue', () => {
  it('converts string to int for INT type', () => {
    expect(normalizeWidgetValue('42', 'INT')).toBe(42);
    expect(normalizeWidgetValue('3.7', 'INT')).toBe(3); // truncates
  });

  it('converts string to float for FLOAT type', () => {
    expect(normalizeWidgetValue('3.14', 'FLOAT')).toBe(3.14);
  });

  it('converts string booleans for BOOLEAN type', () => {
    expect(normalizeWidgetValue('true', 'BOOLEAN')).toBe(true);
    expect(normalizeWidgetValue('false', 'BOOLEAN')).toBe(false);
    expect(normalizeWidgetValue('TRUE', 'BOOLEAN')).toBe(true);
  });

  it('passes through non-string values unchanged', () => {
    expect(normalizeWidgetValue(42, 'INT')).toBe(42);
    expect(normalizeWidgetValue(true, 'BOOLEAN')).toBe(true);
  });

  it('does not convert empty or non-numeric strings for INT/FLOAT', () => {
    expect(normalizeWidgetValue('', 'INT')).toBe('');
    expect(normalizeWidgetValue('abc', 'FLOAT')).toBe('abc');
  });

  it('passes a combo value through unchanged', () => {
    expect(normalizeWidgetValue('euler', ['euler', 'ddim'])).toBe('euler');
  });
});

describe('normalizeComboValue', () => {
  it('normalizes every member of a multi-select without collapsing the array', () => {
    expect(normalizeComboValue([0, 2], [0, 1, 2], true)).toEqual([0, 2]);
    expect(normalizeComboValue(0, [0, 1, 2], true)).toEqual([0]);
  });

  it('returns direct match from options', () => {
    expect(normalizeComboValue('euler', ['euler', 'ddim'])).toBe('euler');
  });

  it('matches by basename (strips path)', () => {
    expect(normalizeComboValue('models/v1-5.safetensors', ['v1-5.safetensors', 'xl.safetensors'])).toBe('v1-5.safetensors');
  });

  it('keeps an unmatched FILE-PICKER value as-is (incomplete option list)', () => {
    // A picked file that isn't in the (stale/incomplete) option list must be
    // sent as-is so the server errors clearly, not swapped for another file.
    expect(normalizeComboValue('my_new_input.png', ['other_a.png', 'other_b.png'])).toBe('my_new_input.png');
    expect(
      normalizeComboValue('subdir/new.safetensors', ['a.safetensors', 'b.safetensors']),
    ).toBe('subdir/new.safetensors');
  });

  it("falls back to a CLOSED ENUM's declared default when it has one", () => {
    expect(normalizeComboValue('Manual', ['SD (480p)', '1.3K (768p)'], false, '1.3K (768p)')).toBe('1.3K (768p)');
    expect(normalizeComboValue('Manual', ['SD (480p)', '1.3K (768p)'], false, 'gone')).toBe('SD (480p)');
  });

  it('falls back to the first option for a CLOSED ENUM when nothing matches', () => {
    // Closed enums list every valid value, so an unmatched value is stale.
    // ComfyUI silently drops a node with an out-of-range combo value (and its
    // whole downstream branch), producing "no output". Falling back to the
    // default keeps the prompt executable. Regression: a dynamic
    // ImpactWildcardProcessor "Select to add Wildcard" placeholder captured in
    // widgets_values ("Select Wildcard 🟢 Full Cache") used to be sent verbatim
    // and excluded the entire prompt-processing branch from the run.
    expect(normalizeComboValue('nonexistent', ['euler', 'ddim'])).toBe('euler');
    expect(
      normalizeComboValue(
        'Select Wildcard 🟢 Full Cache',
        ['Select the Wildcard to add to the text'],
      ),
    ).toBe('Select the Wildcard to add to the text');
  });

  it('treats combos with path-like options as file pickers (keeps value)', () => {
    // Format combos such as VHS "video/h264-mp4" contain a path separator and
    // must not be coerced to a different option.
    expect(
      normalizeComboValue('video/unknown-codec', ['video/h264-mp4', 'image/gif']),
    ).toBe('video/unknown-codec');
  });

  it('keeps a file-like value even when the options list looks enum-like', () => {
    // A picker whose current options happen to lack a recognizable extension
    // must not clobber a genuine file selection; the file-like value is kept.
    // Regression: this guard (and this test) were lost in a merge, which let a
    // real LoRA/checkpoint choice be silently swapped for options[0] at queue
    // time — the run then "succeeds" with a different model than the UI shows.
    expect(
      normalizeComboValue('my_model.safetensors', ['baseline', 'turbo']),
    ).toBe('my_model.safetensors');
    expect(
      normalizeComboValue('subdir/clip', ['baseline', 'turbo']),
    ).toBe('subdir/clip');
  });

  it('returns value as-is for empty options', () => {
    expect(normalizeComboValue('anything', [])).toBe('anything');
  });
});

describe('getDefaultWidgetValue', () => {
  it('uses a display-equivalent advertised combo option for a mismatched Unicode default', () => {
    const declared = '🔞\uFE0FSelect the nsfw add to the text';
    const advertised = '🔞Select the nsfw add to the text';

    expect(getDefaultWidgetValue('COMBO', {
      default: declared,
      options: [advertised, 'nude'],
    })).toBe(advertised);
  });

  it('keeps a numeric combo default that is itself an advertised option', () => {
    expect(getDefaultWidgetValue('COMBO', {
      default: 1,
      options: [1, 2, 4],
    })).toBe(1);
  });
});

describe('numeric combo prompt serialization', () => {
  it('queues a literal numeric V3 COMBO value instead of remapping it as an option index', () => {
    const node = makeNode(1, 'HitPawGeneralImageEnhance', {
      widgets_values: [1],
    });
    const workflow: Workflow = {
      last_node_id: 1,
      last_link_id: 0,
      nodes: [node],
      links: [],
      groups: [],
      config: {},
      version: 1,
    };
    const nodeTypes: NodeTypes = {
      HitPawGeneralImageEnhance: {
        input: {
          required: {
            upscale_factor: ['COMBO', { options: [1, 2, 4] }],
          },
        },
        input_order: { required: ['upscale_factor'], optional: [] },
        output: [],
        output_name: [],
        name: 'HitPawGeneralImageEnhance',
        display_name: 'HitPaw General Image Enhance',
        description: '',
        python_module: '',
        category: '',
      },
    };

    const inputs = buildWorkflowPromptInputs(
      workflow,
      nodeTypes,
      node,
      node.type,
      new Set([node.id]),
      null,
    );

    expect(inputs.upscale_factor).toBe(1);
  });
});

describe('optionsAreFileLike', () => {
  it('detects file-picker option lists (extensions or path separators)', () => {
    expect(optionsAreFileLike(['a.safetensors', 'b.safetensors'])).toBe(true);
    expect(optionsAreFileLike(['subdir/model.ckpt'])).toBe(true);
    expect(optionsAreFileLike(['photo.png', 'clip.mp4'])).toBe(true);
  });

  it('treats human-readable enums as closed (not file-like)', () => {
    expect(optionsAreFileLike(['euler', 'dpmpp_2m'])).toBe(false);
    expect(optionsAreFileLike(['Select the Wildcard to add to the text'])).toBe(false);
    expect(optionsAreFileLike(['enable', 'disable'])).toBe(false);
  });
});

describe('isValueCompatible', () => {
  it('checks combo membership', () => {
    expect(isValueCompatible('euler', ['euler', 'ddim'])).toBe(true);
    expect(isValueCompatible('unknown', ['euler', 'ddim'])).toBe(false);
  });

  it('checks numeric compatibility for INT and FLOAT', () => {
    expect(isValueCompatible(42, 'INT')).toBe(true);
    expect(isValueCompatible('42', 'INT')).toBe(true);
    expect(isValueCompatible('abc', 'INT')).toBe(false);
    expect(isValueCompatible('', 'FLOAT')).toBe(false);
    expect(isValueCompatible(3.14, 'FLOAT')).toBe(true);
  });

  it('checks boolean compatibility', () => {
    expect(isValueCompatible(true, 'BOOLEAN')).toBe(true);
    expect(isValueCompatible('true', 'BOOLEAN')).toBe(true);
    expect(isValueCompatible('false', 'BOOLEAN')).toBe(true);
    expect(isValueCompatible('yes', 'BOOLEAN')).toBe(false);
    expect(isValueCompatible(42, 'BOOLEAN')).toBe(false);
  });

  it('checks string compatibility', () => {
    expect(isValueCompatible('hello', 'STRING')).toBe(true);
    expect(isValueCompatible(42, 'STRING')).toBe(false);
  });

  it('returns true for unknown types', () => {
    expect(isValueCompatible('anything', 'CUSTOM_TYPE')).toBe(true);
  });
});

describe('resolveSource', () => {
  it('resolves a direct link to source node', () => {
    const wf: Workflow = {
      last_node_id: 2,
      last_link_id: 1,
      nodes: [
        makeNode(1, 'Loader'),
        makeNode(2, 'KSampler', { inputs: [{ name: 'model', type: 'MODEL', link: 1 }] }),
      ],
      links: [[1, 1, 0, 2, 0, 'MODEL']],
      groups: [],
      config: {},
      version: 1,
    };

    const result = resolveSource(wf, 1);
    expect(result).toEqual({ nodeId: 1, slotIndex: 0 });
  });

  it('follows Reroute nodes recursively', () => {
    const wf: Workflow = {
      last_node_id: 3,
      last_link_id: 2,
      nodes: [
        makeNode(1, 'Loader', {
          outputs: [{ name: 'MODEL', type: 'MODEL', links: [1] }],
        }),
        makeNode(2, 'Reroute', {
          inputs: [{ name: 'in', type: 'MODEL', link: 1 }],
          outputs: [{ name: 'out', type: 'MODEL', links: [2] }],
        }),
        makeNode(3, 'KSampler', {
          inputs: [{ name: 'model', type: 'MODEL', link: 2 }],
        }),
      ],
      links: [
        [1, 1, 0, 2, 0, 'MODEL'],
        [2, 2, 0, 3, 0, 'MODEL'],
      ],
      groups: [],
      config: {},
      version: 1,
    };

    // Resolve link 2 (Reroute -> KSampler), should trace back to Loader
    const result = resolveSource(wf, 2);
    expect(result).toEqual({ nodeId: 1, slotIndex: 0 });
  });

  it('follows muted nodes (mode 4) like reroutes', () => {
    const wf: Workflow = {
      last_node_id: 3,
      last_link_id: 2,
      nodes: [
        makeNode(1, 'Loader', {
          outputs: [{ name: 'MODEL', type: 'MODEL', links: [1] }],
        }),
        makeNode(2, 'SomeNode', {
          mode: 4, // muted
          inputs: [{ name: 'in', type: 'MODEL', link: 1 }],
          outputs: [{ name: 'out', type: 'MODEL', links: [2] }],
        }),
        makeNode(3, 'KSampler', {
          inputs: [{ name: 'model', type: 'MODEL', link: 2 }],
        }),
      ],
      links: [
        [1, 1, 0, 2, 0, 'MODEL'],
        [2, 2, 0, 3, 0, 'MODEL'],
      ],
      groups: [],
      config: {},
      version: 1,
    };

    const result = resolveSource(wf, 2);
    expect(result).toEqual({ nodeId: 1, slotIndex: 0 });
  });

  it('passes a bypassed node through an input of a comma-separated type', () => {
    // isValidConnection matches CONDITIONING against `H3_COND,CONDITIONING`.
    const wf = (inputType: string): Workflow => ({
      last_node_id: 3,
      last_link_id: 2,
      nodes: [
        makeNode(1, 'Encoder', { outputs: [{ name: 'CONDITIONING', type: 'CONDITIONING', links: [1] }] }),
        makeNode(2, 'Apply', {
          mode: 4,
          inputs: [{ name: 'conditioning', type: inputType, link: 1 }],
          outputs: [{ name: 'conditioning', type: 'CONDITIONING', links: [2] }],
        }),
        makeNode(3, 'Guider', { inputs: [{ name: 'conditioning', type: 'CONDITIONING', link: 2 }] }),
      ],
      links: [
        [1, 1, 0, 2, 0, 'CONDITIONING'],
        [2, 2, 0, 3, 0, 'CONDITIONING'],
      ],
      groups: [],
      config: {},
      version: 1,
    });
    expect(resolveSource(wf('H3_COND,CONDITIONING'), 2)).toEqual({ nodeId: 1, slotIndex: 0 });
    expect(resolveSource(wf('H3_COND,LATENT'), 2)).toBeNull();
  });

  describe('a bypassed node whose chosen input slot is empty', () => {
    const wf: Workflow = {
      last_node_id: 4,
      last_link_id: 4,
      nodes: [
        makeNode(1, 'Source', {
          outputs: [
            { name: 'first', type: 'INT', links: [1] },
            { name: 'second', type: 'INT', links: [2] },
          ],
        }),
        makeNode(2, 'Bypassed', {
          mode: 4,
          inputs: [
            { name: 'a', type: 'INT,FLOAT,IMAGE,LATENT', link: null },
            { name: 'b', type: 'INT,FLOAT,IMAGE,LATENT', link: 1 },
            { name: 'c', type: 'INT,FLOAT,IMAGE,LATENT', link: 2 },
          ],
          outputs: [
            { name: 'INT', type: 'INT', links: [3] },
            { name: 'FLOAT', type: 'FLOAT', links: [] },
          ],
        }),
        makeNode(3, 'Fallback', {
          outputs: [{ name: 'value', type: 'INT', links: [4] }],
        }),
        makeNode(4, 'Consumer', {
          inputs: [
            { name: 'first', type: 'INT', link: 3 },
            { name: 'second', type: 'INT', link: 4 },
          ],
        }),
      ],
      links: [
        [1, 1, 0, 2, 1, 'INT'],
        [2, 1, 1, 2, 2, 'INT'],
        [3, 2, 0, 4, 0, 'INT'],
        [4, 3, 0, 4, 1, 'INT'],
      ],
      groups: [],
      config: {},
      version: 1,
    };

    it('returns null instead of forwarding a connected later input', () => {
      expect(resolveSource(wf, 3)).toBeNull();
    });

    it('leaves the input out of the API prompt and keeps the other connected input', () => {
      const nodeTypes: NodeTypes = {
        Source: {
          name: 'Source', display_name: 'Source', description: '', python_module: '', category: '',
          input: { required: {} }, output: ['INT', 'INT'],
        },
        Fallback: {
          name: 'Fallback', display_name: 'Fallback', description: '', python_module: '', category: '',
          input: { required: {} }, output: ['INT'],
        },
        Consumer: {
          name: 'Consumer', display_name: 'Consumer', description: '', python_module: '', category: '',
          input: { optional: { first: ['*'], second: ['*'] } },
          output: ['INT'],
        },
      };
      const prompt = buildPromptFromWorkflow(wf, nodeTypes) as Record<
        string, { inputs: Record<string, unknown> }
      >;
      expect(prompt['4'].inputs).toEqual({ second: ['3', 0] });
      expect(prompt).not.toHaveProperty('2');
    });
  });

  it.each(['*', ''])('forwards the same slot to a %j consumer regardless of output compatibility', (targetType) => {
    const wf: Workflow = {
      last_node_id: 3,
      last_link_id: 2,
      nodes: [
        makeNode(1, 'Sampler'),
        makeNode(2, 'VAEDecode', {
          mode: 4,
          inputs: [{ name: 'samples', type: 'LATENT', link: 1 }],
          outputs: [{ name: 'IMAGE', type: 'IMAGE', links: [2] }],
        }),
        makeNode(3, 'Consumer', { inputs: [{ name: 'value', type: targetType, link: 2 }] }),
      ],
      links: [
        [1, 1, 0, 2, 0, 'LATENT'],
        [2, 2, 0, 3, 0, targetType],
      ],
      groups: [],
      config: {},
      version: 1,
    };
    expect(resolveSource(wf, 2)).toEqual({ nodeId: 1, slotIndex: 0 });
  });

  it('returns null for non-existent link', () => {
    const wf: Workflow = {
      last_node_id: 1,
      last_link_id: 0,
      nodes: [makeNode(1, 'Loader')],
      links: [],
      groups: [],
      config: {},
      version: 1,
    };
    expect(resolveSource(wf, 999)).toBeNull();
  });

  it('returns null for reroute with no input connection', () => {
    const wf: Workflow = {
      last_node_id: 2,
      last_link_id: 1,
      nodes: [
        makeNode(1, 'Reroute', {
          inputs: [{ name: 'in', type: 'MODEL', link: null }],
          outputs: [{ name: 'out', type: 'MODEL', links: [1] }],
        }),
        makeNode(2, 'KSampler', {
          inputs: [{ name: 'model', type: 'MODEL', link: 1 }],
        }),
      ],
      links: [[1, 1, 0, 2, 0, 'MODEL']],
      groups: [],
      config: {},
      version: 1,
    };

    const result = resolveSource(wf, 1);
    expect(result).toBeNull();
  });

  it('follows KJNodes GetNode/SetNode virtual links', () => {
    const wf: Workflow = {
      last_node_id: 4,
      last_link_id: 2,
      nodes: [
        makeNode(1, 'Loader', {
          outputs: [{ name: 'MODEL', type: 'MODEL', links: [1] }],
        }),
        makeNode(2, 'SetNode', {
          inputs: [{ name: 'MODEL', type: 'MODEL', link: 1 }],
          widgets_values: ['shared_model'],
        }),
        makeNode(3, 'GetNode', {
          outputs: [{ name: 'MODEL', type: 'MODEL', links: [2] }],
          widgets_values: ['shared_model'],
        }),
        makeNode(4, 'KSampler', {
          inputs: [{ name: 'model', type: 'MODEL', link: 2 }],
        }),
      ],
      links: [
        [1, 1, 0, 2, 0, 'MODEL'],
        [2, 3, 0, 4, 0, 'MODEL'],
      ],
      groups: [],
      config: {},
      version: 1,
    };

    expect(resolveSource(wf, 2)).toEqual({ nodeId: 1, slotIndex: 0 });
  });

  it('scopes KJNodes GetNode/SetNode resolution to the expanded subgraph instance', () => {
    const wf: Workflow = {
      last_node_id: 104,
      last_link_id: 3,
      nodes: [
        makeNode(1, 'FirstLoader', {
          outputs: [{ name: 'MODEL', type: 'MODEL', links: [1] }],
        }),
        makeNode(2, 'SetNode', {
          inputs: [{ name: 'MODEL', type: 'MODEL', link: 1 }],
          widgets_values: ['shared_model'],
        }),
        makeNode(101, 'SecondLoader', {
          outputs: [{ name: 'MODEL', type: 'MODEL', links: [2] }],
        }),
        makeNode(102, 'SetNode', {
          inputs: [{ name: 'MODEL', type: 'MODEL', link: 2 }],
          widgets_values: ['shared_model'],
        }),
        makeNode(103, 'GetNode', {
          outputs: [{ name: 'MODEL', type: 'MODEL', links: [3] }],
          widgets_values: ['shared_model'],
        }),
        makeNode(104, 'KSampler', {
          inputs: [{ name: 'model', type: 'MODEL', link: 3 }],
        }),
      ],
      links: [
        [1, 1, 0, 2, 0, 'MODEL'],
        [2, 101, 0, 102, 0, 'MODEL'],
        [3, 103, 0, 104, 0, 'MODEL'],
      ],
      groups: [],
      config: {},
      version: 1,
    };
    const promptKeyMap = new Map<number, string>([
      [2, '10:2'],
      [102, '20:2'],
      [103, '20:3'],
    ]);

    expect(resolveSource(wf, 3, new Set(), promptKeyMap)).toEqual({
      nodeId: 101,
      slotIndex: 0,
    });
  });

  it('does not resolve scoped KJNodes GetNode to a SetNode from another scope', () => {
    const wf: Workflow = {
      last_node_id: 4,
      last_link_id: 2,
      nodes: [
        makeNode(1, 'Loader', {
          outputs: [{ name: 'MODEL', type: 'MODEL', links: [1] }],
        }),
        makeNode(2, 'SetNode', {
          inputs: [{ name: 'MODEL', type: 'MODEL', link: 1 }],
          widgets_values: ['shared_model'],
        }),
        makeNode(3, 'GetNode', {
          outputs: [{ name: 'MODEL', type: 'MODEL', links: [2] }],
          widgets_values: ['shared_model'],
        }),
        makeNode(4, 'KSampler', {
          inputs: [{ name: 'model', type: 'MODEL', link: 2 }],
        }),
      ],
      links: [
        [1, 1, 0, 2, 0, 'MODEL'],
        [2, 3, 0, 4, 0, 'MODEL'],
      ],
      groups: [],
      config: {},
      version: 1,
    };
    const promptKeyMap = new Map<number, string>([
      [2, '10:2'],
      [3, '20:3'],
    ]);

    expect(resolveSource(wf, 2, new Set(), promptKeyMap)).toBeNull();
  });

  describe('a KJNodes GetNode inside a subgraph reading a Set in an enclosing graph', () => {
    // 1 Loader → 2 SetNode('vae') at the root; 3 GetNode('vae') → 4 VAEDecode
    // inside instance 10. KJ's resolveVirtualOutput looks up through the
    // ancestors, and gives up when more than one Set of that name is in reach.
    const wf = (extraSetter: boolean): Workflow => ({
      last_node_id: 6,
      last_link_id: 3,
      nodes: [
        makeNode(1, 'Loader', { outputs: [{ name: 'VAE', type: 'VAE', links: [1] }] }),
        makeNode(2, 'SetNode', { inputs: [{ name: 'VAE', type: 'VAE', link: 1 }], widgets_values: ['vae'] }),
        makeNode(3, 'GetNode', { outputs: [{ name: 'VAE', type: 'VAE', links: [2] }], widgets_values: ['vae'] }),
        makeNode(4, 'VAEDecode', { inputs: [{ name: 'vae', type: 'VAE', link: 2 }] }),
        ...(extraSetter
          ? [
            makeNode(5, 'Loader', { outputs: [{ name: 'VAE', type: 'VAE', links: [3] }] }),
            makeNode(6, 'SetNode', { inputs: [{ name: 'VAE', type: 'VAE', link: 3 }], widgets_values: ['vae'] }),
          ]
          : []),
      ],
      links: [
        [1, 1, 0, 2, 0, 'VAE'],
        [2, 3, 0, 4, 0, 'VAE'],
        ...(extraSetter ? [[3, 5, 0, 6, 0, 'VAE'] as Workflow['links'][number]] : []),
      ],
      groups: [],
      config: {},
      version: 1,
    });
    const promptKeyMap = new Map<number, string>([
      [1, '1'], [2, '2'], [3, '10:3'], [4, '10:4'], [5, '10:20:5'], [6, '10:20:6'],
    ]);

    it('resolves to the root Set', () => {
      expect(resolveSource(wf(false), 2, new Set(), promptKeyMap)).toEqual({ nodeId: 1, slotIndex: 0 });
    });

    it('ignores a Set in a nested subgraph below it', () => {
      expect(resolveSource(wf(true), 2, new Set(), promptKeyMap)).toEqual({ nodeId: 1, slotIndex: 0 });
    });

    it('resolves nothing when two Sets of that name are in reach', () => {
      const nested = new Map(promptKeyMap);
      nested.set(3, '10:30:3');
      nested.set(4, '10:30:4');
      nested.set(5, '10:5');
      nested.set(6, '10:6');
      expect(resolveSource(wf(true), 2, new Set(), nested)).toBeNull();
    });
  });

  describe('an easy-use getNode', () => {
    // 1 Loader → 2 easy setNode('vae'); 3 getter('vae') → 4 VAEDecode.
    const wf = (getterType: string): Workflow => ({
      last_node_id: 4,
      last_link_id: 2,
      nodes: [
        makeNode(1, 'Loader', { outputs: [{ name: 'VAE', type: 'VAE', links: [1] }] }),
        makeNode(2, 'easy setNode', { inputs: [{ name: 'VAE', type: 'VAE', link: 1 }], widgets_values: ['vae'] }),
        makeNode(3, getterType, { outputs: [{ name: 'VAE', type: 'VAE', links: [2] }], widgets_values: ['vae'] }),
        makeNode(4, 'VAEDecode', { inputs: [{ name: 'vae', type: 'VAE', link: 2 }] }),
      ],
      links: [
        [1, 1, 0, 2, 0, 'VAE'],
        [2, 3, 0, 4, 0, 'VAE'],
      ],
      groups: [],
      config: {},
      version: 1,
    });

    it('reads the easy setNode of that name in its own graph', () => {
      const keys = new Map<number, string>([[1, '1'], [2, '2'], [3, '3'], [4, '4']]);
      expect(resolveSource(wf('easy getNode'), 2, new Set(), keys)).toEqual({ nodeId: 1, slotIndex: 0 });
    });

    it('does not look up into an enclosing graph', () => {
      const keys = new Map<number, string>([[1, '1'], [2, '2'], [3, '10:3'], [4, '10:4']]);
      expect(resolveSource(wf('easy getNode'), 2, new Set(), keys)).toBeNull();
    });

    it('is not what a KJNodes GetNode reads', () => {
      expect(resolveSource(wf('GetNode'), 2)).toBeNull();
    });
  });

  it('serializes scoped KJNodes sources with prompt keys through buildWorkflowPromptInputs', () => {
    const target = makeNode(104, 'KSampler', {
      inputs: [{ name: 'model', type: 'MODEL', link: 3 }],
    });
    const wf: Workflow = {
      last_node_id: 104,
      last_link_id: 3,
      nodes: [
        makeNode(1, 'FirstLoader', {
          outputs: [{ name: 'MODEL', type: 'MODEL', links: [1] }],
        }),
        makeNode(2, 'SetNode', {
          inputs: [{ name: 'MODEL', type: 'MODEL', link: 1 }],
          widgets_values: ['shared_model'],
        }),
        makeNode(101, 'SecondLoader', {
          outputs: [{ name: 'MODEL', type: 'MODEL', links: [2] }],
        }),
        makeNode(102, 'SetNode', {
          inputs: [{ name: 'MODEL', type: 'MODEL', link: 2 }],
          widgets_values: ['shared_model'],
        }),
        makeNode(103, 'GetNode', {
          outputs: [{ name: 'MODEL', type: 'MODEL', links: [3] }],
          widgets_values: ['shared_model'],
        }),
        target,
      ],
      links: [
        [1, 1, 0, 2, 0, 'MODEL'],
        [2, 101, 0, 102, 0, 'MODEL'],
        [3, 103, 0, 104, 0, 'MODEL'],
      ],
      groups: [],
      config: {},
      version: 1,
    };
    const promptKeyMap = new Map<number, string>([
      [1, '10:1'],
      [2, '10:2'],
      [101, '20:1'],
      [102, '20:2'],
      [103, '20:3'],
      [104, '20:4'],
    ]);
    const nodeTypes: NodeTypes = {
      KSampler: {
        input: {
          required: {
            model: ['MODEL', {}],
          },
        },
        input_order: {
          required: ['model'],
          optional: [],
        },
        output: [],
        output_name: [],
        name: 'KSampler',
        display_name: 'KSampler',
        description: '',
        python_module: '',
        category: '',
      },
    };

    const inputs = buildWorkflowPromptInputs(
      wf,
      nodeTypes,
      target,
      'KSampler',
      new Set([1, 101, 104]),
      null,
      undefined,
      promptKeyMap,
    );

    expect(inputs.model).toEqual(['20:1', 0]);
  });

  it('returns null for GetNode without a matching SetNode', () => {
    const wf: Workflow = {
      last_node_id: 2,
      last_link_id: 1,
      nodes: [
        makeNode(1, 'GetNode', {
          outputs: [{ name: 'MODEL', type: 'MODEL', links: [1] }],
          widgets_values: ['missing_model'],
        }),
        makeNode(2, 'KSampler', {
          inputs: [{ name: 'model', type: 'MODEL', link: 1 }],
        }),
      ],
      links: [[1, 1, 0, 2, 0, 'MODEL']],
      groups: [],
      config: {},
      version: 1,
    };

    expect(resolveSource(wf, 1)).toBeNull();
  });
});

describe('seed override application in buildWorkflowPromptInputs', () => {
  it("replaces a 'seed' INT widget value with the override (stock KSampler)", () => {
    const node = makeNode(1, 'KSampler', {
      widgets_values: [-1],
    });
    const wf: Workflow = {
      last_node_id: 1,
      last_link_id: 0,
      nodes: [node],
      links: [],
      groups: [],
      config: {},
      version: 1,
    };
    const nodeTypes: NodeTypes = {
      KSampler: {
        input: {
          required: {
            seed: ['INT', { default: 0, min: 0, max: SEED_MAX }],
          },
        },
        input_order: { required: ['seed'], optional: [] },
        output: [],
        output_name: [],
        name: 'KSampler',
        display_name: 'KSampler',
        description: '',
        python_module: '',
        category: '',
      },
    };

    const inputs = buildWorkflowPromptInputs(
      wf, nodeTypes, node, 'KSampler', new Set([1]), null, { 1: 12345 },
    );

    expect(inputs.seed).toBe(12345);
  });

  it("replaces a 'noise_seed' INT widget value with the override (Efficient KSampler Adv)", () => {
    // Regression for issue #57: Efficient KSampler Adv names its seed input
    // 'noise_seed' with min=0. When the user picks a special seed mode the
    // widget holds -1, and the override path must rewrite inputs.noise_seed
    // rather than passing -1 through to the server.
    const node = makeNode(1, 'KSampler Adv (Efficient)', {
      widgets_values: ['enable', -1],
    });
    const wf: Workflow = {
      last_node_id: 1,
      last_link_id: 0,
      nodes: [node],
      links: [],
      groups: [],
      config: {},
      version: 1,
    };
    const nodeTypes: NodeTypes = {
      'KSampler Adv (Efficient)': {
        input: {
          required: {
            add_noise: [['enable', 'disable'], {}],
            noise_seed: ['INT', { default: 0, min: 0, max: SEED_MAX }],
          },
        },
        input_order: { required: ['add_noise', 'noise_seed'], optional: [] },
        output: [],
        output_name: [],
        name: 'KSampler Adv (Efficient)',
        display_name: 'KSampler Adv (Efficient)',
        description: '',
        python_module: '',
        category: '',
      },
    };

    const inputs = buildWorkflowPromptInputs(
      wf, nodeTypes, node, 'KSampler Adv (Efficient)', new Set([1]), null, { 1: 67890 },
    );

    expect(inputs.noise_seed).toBe(67890);
    expect(inputs.add_noise).toBe('enable');
  });

  it("reads later widgets at the correct index when control_after_generate is stripped (Efficient KSampler Adv)", () => {
    // Regression for the off-by-one bug: Efficient Nodes removes the auto
    // control_after_generate widget on the JS side, so widgets_values is one
    // slot shorter than the declared widget order. Inputs after noise_seed
    // (sampler_name, scheduler, preview_method, etc.) should still read from
    // the right positions instead of being shifted by one.
    const node = makeNode(1, 'KSampler Adv (Efficient)', {
      widgets_values: [
        'enable',     // add_noise
        42,           // noise_seed
        // (no control_after_generate slot — stripped by Efficient Nodes)
        20,           // steps
        'euler',      // sampler_name
        'karras',     // scheduler
        'auto',       // preview_method
      ],
    });
    const wf: Workflow = {
      last_node_id: 1,
      last_link_id: 0,
      nodes: [node],
      links: [],
      groups: [],
      config: {},
      version: 1,
    };
    const nodeTypes: NodeTypes = {
      'KSampler Adv (Efficient)': {
        input: {
          required: {
            add_noise: [['enable', 'disable'], {}],
            noise_seed: ['INT', { default: 0, min: 0, max: SEED_MAX }],
            steps: ['INT', { default: 20, min: 1, max: 10000 }],
            sampler_name: [['euler', 'dpmpp_2m'], {}],
            scheduler: [['karras', 'normal'], {}],
            preview_method: [['auto', 'latent2rgb', 'taesd', 'none'], {}],
          },
        },
        input_order: {
          required: ['add_noise', 'noise_seed', 'steps', 'sampler_name', 'scheduler', 'preview_method'],
          optional: [],
        },
        output: [],
        output_name: [],
        name: 'KSampler Adv (Efficient)',
        display_name: 'KSampler Adv (Efficient)',
        description: '',
        python_module: '',
        category: '',
      },
    };

    const inputs = buildWorkflowPromptInputs(
      wf, nodeTypes, node, 'KSampler Adv (Efficient)', new Set([1]), null,
    );

    expect(inputs.noise_seed).toBe(42);
    expect(inputs.steps).toBe(20);
    expect(inputs.sampler_name).toBe('euler');
    expect(inputs.scheduler).toBe('karras');
    expect(inputs.preview_method).toBe('auto');
  });

  it("skips a control_after_generate slot that is present but null (KSampler SDXL Eff. real-world workflow)", () => {
    // Regression for the KSampler SDXL (Eff.) shape observed in user
    // workflows: the control_after_generate slot is retained at index 1
    // but its value is null. The walker must still treat it as the control
    // slot (skip past it) so the following inputs read from the right
    // positions and the seed override applies to noise_seed.
    const node = makeNode(1, 'KSampler SDXL (Eff.)', {
      widgets_values: [
        -1,                  // noise_seed
        null,                // control_after_generate (present but blank)
        35,                  // steps
        6.5,                 // cfg
        'euler_ancestral',   // sampler_name
        'karras',            // scheduler
        0,                   // start_at_step
        -1,                  // refine_at_step
        'latent2rgb',        // preview_method
        'true',              // vae_decode
      ],
    });
    const wf: Workflow = {
      last_node_id: 1,
      last_link_id: 0,
      nodes: [node],
      links: [],
      groups: [],
      config: {},
      version: 1,
    };
    const nodeTypes: NodeTypes = {
      'KSampler SDXL (Eff.)': {
        input: {
          required: {
            noise_seed: ['INT', { default: 0, min: 0, max: SEED_MAX }],
            steps: ['INT', { default: 20, min: 1, max: 10000 }],
            cfg: ['FLOAT', { default: 7.0, min: 0.0, max: 100.0 }],
            sampler_name: [['euler', 'euler_ancestral', 'dpmpp_2m'], {}],
            scheduler: [['karras', 'normal'], {}],
            start_at_step: ['INT', { default: 0, min: 0, max: 10000 }],
            refine_at_step: ['INT', { default: -1, min: -1, max: 10000 }],
            preview_method: [['auto', 'latent2rgb', 'taesd', 'none'], {}],
            vae_decode: [['true', 'true (tiled)', 'false'], {}],
          },
        },
        input_order: {
          required: [
            'noise_seed', 'steps', 'cfg', 'sampler_name', 'scheduler',
            'start_at_step', 'refine_at_step', 'preview_method', 'vae_decode',
          ],
          optional: [],
        },
        output: [],
        output_name: [],
        name: 'KSampler SDXL (Eff.)',
        display_name: 'KSampler SDXL (Eff.)',
        description: '',
        python_module: '',
        category: '',
      },
    };

    const inputs = buildWorkflowPromptInputs(
      wf, nodeTypes, node, 'KSampler SDXL (Eff.)', new Set([1]), null, { 1: 999 },
    );

    expect(inputs.noise_seed).toBe(999); // override applied
    expect(inputs.steps).toBe(35);
    expect(inputs.cfg).toBe(6.5);
    expect(inputs.sampler_name).toBe('euler_ancestral');
    expect(inputs.scheduler).toBe('karras');
    expect(inputs.start_at_step).toBe(0);
    expect(inputs.refine_at_step).toBe(-1);
    expect(inputs.preview_method).toBe('latent2rgb');
    expect(inputs.vae_decode).toBe('true');
  });

  it("still skips the control_after_generate slot when it is present (stock KSampler)", () => {
    const node = makeNode(1, 'KSampler', {
      widgets_values: [
        42,           // seed
        'fixed',      // control_after_generate (stock ComfyUI auto-widget)
        20,           // steps
        'euler',      // sampler_name
      ],
    });
    const wf: Workflow = {
      last_node_id: 1,
      last_link_id: 0,
      nodes: [node],
      links: [],
      groups: [],
      config: {},
      version: 1,
    };
    const nodeTypes: NodeTypes = {
      KSampler: {
        input: {
          required: {
            seed: ['INT', { default: 0, min: 0, max: SEED_MAX }],
            steps: ['INT', { default: 20, min: 1, max: 10000 }],
            sampler_name: [['euler', 'dpmpp_2m'], {}],
          },
        },
        input_order: { required: ['seed', 'steps', 'sampler_name'], optional: [] },
        output: [],
        output_name: [],
        name: 'KSampler',
        display_name: 'KSampler',
        description: '',
        python_module: '',
        category: '',
      },
    };

    const inputs = buildWorkflowPromptInputs(
      wf, nodeTypes, node, 'KSampler', new Set([1]), null,
    );

    expect(inputs.seed).toBe(42);
    expect(inputs.steps).toBe(20);
    expect(inputs.sampler_name).toBe('euler');
  });

  it("leaves the seed alone when no override is present", () => {
    const node = makeNode(1, 'KSampler Adv (Efficient)', {
      widgets_values: ['enable', 42],
    });
    const wf: Workflow = {
      last_node_id: 1,
      last_link_id: 0,
      nodes: [node],
      links: [],
      groups: [],
      config: {},
      version: 1,
    };
    const nodeTypes: NodeTypes = {
      'KSampler Adv (Efficient)': {
        input: {
          required: {
            add_noise: [['enable', 'disable'], {}],
            noise_seed: ['INT', { default: 0, min: 0, max: SEED_MAX }],
          },
        },
        input_order: { required: ['add_noise', 'noise_seed'], optional: [] },
        output: [],
        output_name: [],
        name: 'KSampler Adv (Efficient)',
        display_name: 'KSampler Adv (Efficient)',
        description: '',
        python_module: '',
        category: '',
      },
    };

    const inputs = buildWorkflowPromptInputs(
      wf, nodeTypes, node, 'KSampler Adv (Efficient)', new Set([1]), null, undefined,
    );

    expect(inputs.noise_seed).toBe(42);
  });
});

describe('resolveComboOption', () => {
  it('matches extensionless and base-path values to combo options', () => {
    const options = ['foo.safetensors', 'bar.safetensors'];
    expect(resolveComboOption('models/foo', options)).toBe('foo.safetensors');
    expect(resolveComboOption('nested/path/bar.safetensors', options)).toBe('bar.safetensors');
  });

  it('never reads a number as an option index, as stock sends it unchanged', () => {
    // ConditioningKrea2Rebalance gained a leading preset combo, so a saved
    // multiplier of 0.5 lands in it; stock sends 0.5 and the server rejects it.
    expect(resolveComboOption(0.5, ['balanced', 'detail', 'subtle'])).toBeUndefined();
    expect(resolveComboOption(1, ['euler', 'ddim', 'dpmpp'])).toBeUndefined();
    expect(sentComboValue(0.5, ['balanced', 'detail', 'subtle'])).toBe(0.5);
  });

  it('never matches a number with a string option or the reverse, as the server does not', () => {
    expect(resolveComboOption(1, ['1', '2'])).toBeUndefined();
    expect(resolveComboOption('1', [1, 2])).toBeUndefined();
    expect(sentComboValue(1, ['1', '2'])).toBe(1);
    expect(sentComboValue('1', [1, 2])).toBe('1');
    expect(resolveComboOption(512, [512, 768])).toBe(512);
    // The loose matching of strings against strings is unchanged.
    expect(resolveComboOption('loras/style.safetensors', ['style.safetensors'])).toBe('style.safetensors');
    expect(resolveComboOption('style', [1, 'style.safetensors'])).toBe('style.safetensors');
  });

  it('prefers a numeric option value over interpreting it as an index', () => {
    expect(resolveComboOption(1, [1, 2, 4])).toBe(1);
    expect(resolveComboOption(0, ['disabled', 'center', 0])).toBe(0);
  });

  it('matches labels that differ only by an emoji variation selector', () => {
    expect(resolveComboOption(
      '🔞\uFE0FSelect the nsfw add to the text',
      ['🔞Select the nsfw add to the text', 'nude'],
    )).toBe('🔞Select the nsfw add to the text');
  });
});

describe('lora manager prompt serialization', () => {
  const nodeTypes: NodeTypes = {
    'Lora Loader (LoraManager)': {
      input: {
        required: {
          text: ['STRING', {}],
        },
      },
      input_order: {
        required: ['text'],
        optional: [],
      },
      output: [],
      output_name: [],
      name: 'Lora Loader (LoraManager)',
      display_name: 'Lora Loader (LoraManager)',
      description: '',
      python_module: '',
      category: '',
    },
  };

  it('includes loras input from widgetIndexMap in workflow prompt', () => {
    const loras = [{ name: 'foo.safetensors', strength: 0.7 }];
    const node = makeNode(1, 'Lora Loader (LoraManager)', {
      widgets_values: ['prompt', loras],
    });
    const workflow: Workflow = {
      last_node_id: 1,
      last_link_id: 0,
      nodes: [node],
      links: [],
      groups: [],
      config: {},
      version: 1,
    };

    const inputs = buildWorkflowPromptInputs(
      workflow,
      nodeTypes,
      node,
      'Lora Loader (LoraManager)',
      new Set([1]),
      { text: 0, loras: 1 },
    );

    // Desktop re-syncs the text from the list, appending tags it lacks.
    expect(inputs).toMatchObject({
      text: 'prompt <lora:foo.safetensors:0.70>',
      loras: { __value__: loras },
    });
  });

  // Regression, issue #87. A two-element array is a `[node_id, slot]` link in
  // ComfyUI's prompt format, so a bare two-lora list reads as a wired input to
  // anything that walks the prompt. Impact Pack's on-prompt hook does exactly
  // that and dies on it, which stops ImpactWildcardProcessor populating its
  // wildcards for the whole workflow.
  it('never emits a lora list as a bare array, whatever its length', () => {
    for (const count of [0, 1, 2, 3]) {
      const loras = Array.from({ length: count }, (_, i) => ({
        name: `lora${i}.safetensors`,
        strength: 1,
      }));
      const node = makeNode(1, 'Lora Loader (LoraManager)', {
        widgets_values: ['prompt', loras],
      });
      const workflow: Workflow = {
        last_node_id: 1,
        last_link_id: 0,
        nodes: [node],
        links: [],
        groups: [],
        config: {},
        version: 1,
      };

      const inputs = buildWorkflowPromptInputs(
        workflow,
        nodeTypes,
        node,
        'Lora Loader (LoraManager)',
        new Set([1]),
        { text: 0, loras: 1 },
      );

      expect(Array.isArray(inputs.loras), `${count} lora(s)`).toBe(false);
      expect(inputs.loras).toEqual({ __value__: loras });
    }
  });

});

describe('trigger word prompt serialization', () => {
  const nodeTypes: NodeTypes = {
    'TriggerWord Toggle (LoraManager)': {
      input: {
        required: {
          group_mode: ['BOOLEAN', {}],
          default_active: ['BOOLEAN', {}],
          allow_strength_adjustment: ['BOOLEAN', {}],
        },
      },
      input_order: {
        required: ['group_mode', 'default_active', 'allow_strength_adjustment'],
        optional: [],
      },
      output: [],
      output_name: [],
      name: 'TriggerWord Toggle (LoraManager)',
      display_name: 'TriggerWord Toggle (LoraManager)',
      description: '',
      python_module: '',
      category: '',
    },
  };

  function makeTriggerWorkflow(node: WorkflowNode): Workflow {
    return {
      last_node_id: node.id,
      last_link_id: 0,
      nodes: [node],
      links: [],
      groups: [],
      config: {},
      version: 1,
    };
  }

  // Regression, issue #87. Lora Manager adds `trigger_words` as an input SLOT and
  // keeps its five widget values as group_mode / default_active /
  // allow_strength_adjustment / the toggle DOM widget / orinalMessage. object_info
  // declares `trigger_words` all the same, so the positional fallback used to hand
  // it the toggle list — a two-element array of objects on the wire, which is the
  // shape that breaks Impact Pack's prompt hook. Lora Manager ignored the value
  // (it only honours a string override), so dropping it changes nothing but the
  // wire shape.
  it('drops the mis-mapped trigger_words slot and wraps the toggle list', () => {
    const declaringNodeTypes: NodeTypes = {
      'TriggerWord Toggle (LoraManager)': {
        ...nodeTypes['TriggerWord Toggle (LoraManager)'],
        input: {
          required: {
            group_mode: ['BOOLEAN', {}],
            default_active: ['BOOLEAN', {}],
            allow_strength_adjustment: ['BOOLEAN', {}],
            trigger_words: ['STRING', {}],
          },
        },
      },
    };
    const list = [{ text: 'one', active: true }, { text: 'two', active: true }];
    const node = makeNode(5, 'TriggerWord Toggle (LoraManager)', {
      widgets_values: [true, true, false, list, 'one, two'],
    });
    const inputs = buildWorkflowPromptInputs(
      makeTriggerWorkflow(node),
      declaringNodeTypes,
      node,
      'TriggerWord Toggle (LoraManager)',
      new Set([5]),
      null,
    );

    expect('trigger_words' in inputs).toBe(false);
    expect(inputs.toggle_trigger_words).toEqual({ __value__: list });
    expect(inputs.orinalMessage).toBe('one, two');
    const bareArrays = Object.entries(inputs).filter(([, v]) => Array.isArray(v));
    expect(bareArrays).toEqual([]);
  });

  it('uses originalMessage key when present in widgetIndexMap', () => {
    const list = [{ text: 'foo', active: true }];
    const node = makeNode(5, 'TriggerWord Toggle (LoraManager)', {
      widgets_values: [true, true, false, list, 'foo'],
    });
    const workflow = makeTriggerWorkflow(node);
    const inputs = buildWorkflowPromptInputs(
      workflow,
      nodeTypes,
      node,
      'TriggerWord Toggle (LoraManager)',
      new Set([5]),
      { group_mode: 0, default_active: 1, allow_strength_adjustment: 2, toggle_trigger_words: 3, originalMessage: 4 },
    );

    expect(inputs.toggle_trigger_words).toEqual({ __value__: list });
    expect(inputs.originalMessage).toBe('foo');
  });

  it('falls back to orinalMessage key when originalMessage is not mapped', () => {
    const list = [{ text: 'foo', active: true }];
    const node = makeNode(6, 'TriggerWord Toggle (LoraManager)', {
      widgets_values: [true, true, false, list, 'foo'],
    });
    const workflow = makeTriggerWorkflow(node);
    const inputs = buildWorkflowPromptInputs(
      workflow,
      nodeTypes,
      node,
      'TriggerWord Toggle (LoraManager)',
      new Set([6]),
      { group_mode: 0, default_active: 1, allow_strength_adjustment: 2, toggle_trigger_words: 3 },
    );

    expect(inputs.toggle_trigger_words).toEqual({ __value__: list });
    expect(inputs.orinalMessage).toBe('foo');
  });

  it('prefers mapped trigger-word list index when earlier empty arrays exist', () => {
    const list = [{ text: 'mapped', active: true }];
    const node = makeNode(7, 'TriggerWord Toggle (LoraManager)', {
      widgets_values: [true, [], false, list, 'mapped'],
    });
    const workflow = makeTriggerWorkflow(node);
    const inputs = buildWorkflowPromptInputs(
      workflow,
      nodeTypes,
      node,
      'TriggerWord Toggle (LoraManager)',
      new Set([7]),
      { group_mode: 0, default_active: 2, toggle_trigger_words: 3, originalMessage: 4 },
    );

    expect(inputs.toggle_trigger_words).toEqual({ __value__: list });
    expect(inputs.originalMessage).toBe('mapped');
  });
});

describe('filename_prefix replacements', () => {
  const nodeTypes: NodeTypes = {
    EmptyLatentImage: {
      input: {
        required: {
          width: ['INT', {}],
          height: ['INT', {}],
        },
      },
      input_order: {
        required: ['width', 'height'],
        optional: [],
      },
      output: [],
      output_name: [],
      name: 'EmptyLatentImage',
      display_name: 'Empty Latent Image',
      description: '',
      python_module: '',
      category: '',
    },
    SaveImage: {
      input: {
        required: {
          images: ['IMAGE', {}],
          filename_prefix: ['STRING', {}],
        },
      },
      input_order: {
        required: ['images', 'filename_prefix'],
        optional: [],
      },
      output: [],
      output_name: [],
      name: 'SaveImage',
      display_name: 'SaveImage',
      description: '',
      python_module: '',
      category: '',
    },
  };

  function createWorkflow(): { workflow: Workflow; saveNode: WorkflowNode } {
    const sourceNode = makeNode(1, 'EmptyLatentImage', {
      properties: {
        'Node name for S&R': 'Empty Latent Image',
      },
      widgets_values: [768, 512],
    });

    const saveNode = makeNode(2, 'SaveImage', {
      inputs: [{ name: 'images', type: 'IMAGE', link: null }],
      widgets_values: ['video/%date:yyyy-MM-dd%/%date:hhmmss%_%Empty Latent Image.width%?bad'],
    });

    const workflow: Workflow = {
      last_node_id: 2,
      last_link_id: 0,
      nodes: [sourceNode, saveNode],
      links: [],
      groups: [],
      config: {},
      version: 1,
      widget_idx_map: {
        '1': { width: 0, height: 1 },
        '2': { filename_prefix: 0 },
      },
    };

    return { workflow, saveNode };
  }

  it('applies %date and %Node.widget replacements in workflow prompt serialization', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-02-21T14:05:09'));

    const { workflow, saveNode } = createWorkflow();
    const inputs = buildWorkflowPromptInputs(
      workflow,
      nodeTypes,
      saveNode,
      'SaveImage',
      new Set([1, 2]),
      { filename_prefix: 0 },
    );

    expect(inputs.filename_prefix).toBe('video/2026-02-21/140509_768?bad');
  });

});

describe('Lora Manager list inputs', () => {
  const workflow = { last_node_id: 1, last_link_id: 0, nodes: [], links: [], groups: [], config: {}, version: 0.4 } as Workflow;
  const types = {
    'Image Comparer (rgthree)': { input: { required: {} }, output: [], output_name: [], name: 'Image Comparer (rgthree)', display_name: 'Image Comparer', description: '', python_module: '', category: '' },
    'Lora Loader (LoraManager)': { input: { required: {} }, output: [], output_name: [], name: 'Lora Loader (LoraManager)', display_name: 'Lora Loader', description: '', python_module: '', category: '' },
  } as unknown as NodeTypes;

  it('sends no loras for a node that only happens to hold an empty list', () => {
    const node = makeNode(1, 'Image Comparer (rgthree)', { widgets_values: [[]] });
    expect(buildWorkflowPromptInputs(workflow, types, node, node.type, new Set([1]), null)).not.toHaveProperty('loras');
  });

  it('still wraps a Lora Manager loader list as stock serializes it', () => {
    const loras = [{ name: 'style', strength: 0.8, active: true }];
    const node = makeNode(1, 'Lora Loader (LoraManager)', { widgets_values: ['<lora:style:0.8>', loras] });
    expect(buildWorkflowPromptInputs(workflow, types, node, node.type, new Set([1]), null).loras).toEqual({ __value__: loras });
  });
});

describe('Power Lora Loader rows', () => {
  it('names each row lora_1, lora_2, … in order, as rgthree does on load', () => {
    const workflow = { last_node_id: 1, last_link_id: 0, nodes: [], links: [], groups: [], config: {}, version: 0.4 } as Workflow;
    const types = {
      'Power Lora Loader (rgthree)': { input: { required: {} }, output: [], output_name: [], name: 'Power Lora Loader (rgthree)', display_name: 'Power Lora Loader', description: '', python_module: '', category: '' },
    } as unknown as NodeTypes;
    const first = { on: true, lora: 'a.safetensors', strength: 1 };
    const second = { on: false, lora: 'b.safetensors', strength: 0.5 };
    const node = makeNode(1, 'Power Lora Loader (rgthree)', {
      widgets_values: [{}, { type: 'PowerLoraLoaderHeaderWidget' }, first, second, {}, ''],
    });
    const inputs = buildWorkflowPromptInputs(workflow, types, node, node.type, new Set([1]), null);
    expect(Object.keys(inputs).filter((key) => key.startsWith('lora_'))).toEqual(['lora_1', 'lora_2']);
    expect(inputs.lora_1).toEqual(first);
    expect(inputs.lora_2).toEqual(second);
  });

  it('sends strengthTwo only in Separate Model & Clip mode, as serializeValue does', () => {
    const workflow = { last_node_id: 1, last_link_id: 0, nodes: [], links: [], groups: [], config: {}, version: 0.4 } as Workflow;
    const types = {
      'Power Lora Loader (rgthree)': { input: { required: {} }, output: [], output_name: [], name: 'Power Lora Loader (rgthree)', display_name: 'Power Lora Loader', description: '', python_module: '', category: '' },
    } as unknown as NodeTypes;
    const row = { on: true, lora: 'a.safetensors', strength: 0.7, strengthTwo: null };
    const build = (mode: string) => {
      const node = makeNode(1, 'Power Lora Loader (rgthree)', { widgets_values: [{}, row], properties: { 'Show Strengths': mode } });
      return buildWorkflowPromptInputs(workflow, types, node, node.type, new Set([1]), null).lora_1;
    };
    expect(build('Single Strength')).toEqual({ on: true, lora: 'a.safetensors', strength: 0.7 });
    expect(build('Separate Model & Clip')).toEqual({ on: true, lora: 'a.safetensors', strength: 0.7, strengthTwo: 1 });
  });
});

describe('filename_prefix text replacements', () => {
  const workflow = { last_node_id: 1, last_link_id: 0, nodes: [], links: [], groups: [], config: {}, version: 0.4 } as Workflow;
  const saver = (name: string) => ({
    [name]: { input: { required: { filename_prefix: ['STRING', {}] } }, output: [], output_name: [], name, display_name: name, description: '', python_module: '', category: '' },
  }) as unknown as NodeTypes;
  const prefix = (type: string) => buildWorkflowPromptInputs(
    workflow, saver(type), makeNode(1, type, { widgets_values: ['out/%date:yyyy%'] }), type, new Set([1]), null,
  ).filename_prefix;

  it("resolves the date on stock's own save nodes", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-30T12:00:00'));
    expect(prefix('SaveImage')).toBe('out/2026');
  });

  it('resolves them on the custom savers whose own JS does', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-30T12:00:00'));
    expect(prefix('VHS_VideoCombine')).toBe('out/2026');
    expect(prefix('SaveImageKJ')).toBe('out/2026');
    expect(prefix('VideoCombineV2')).toBe('out/2026');
  });

  it('leaves the tokens to any other node', () => {
    expect(prefix('SaveImageWithMetaData')).toBe('out/%date:yyyy%');
  });
});

describe('a widget input fed by a muted node', () => {
  it('keeps its own value, as stock serializes widgets before links', () => {
    const types = {
      VAELoader: { input: { required: { vae_name: [['a.safetensors', 'b.safetensors'], {}] } }, output: ['VAE'], output_name: ['VAE'], name: 'VAELoader', display_name: 'Load VAE', description: '', python_module: '', category: '' },
    } as unknown as NodeTypes;
    const wf = (sourceMode: number): Workflow => ({
      last_node_id: 2,
      last_link_id: 1,
      nodes: [
        makeNode(1, 'Sliders', { mode: sourceMode, outputs: [{ name: 'value', type: '*', links: [1] }] }),
        makeNode(2, 'VAELoader', {
          inputs: [{ name: 'vae_name', type: 'COMBO', widget: { name: 'vae_name' }, link: 1 }],
          widgets_values: ['b.safetensors'],
        }),
      ],
      links: [[1, 1, 0, 2, 0, 'COMBO']],
      groups: [],
      config: {},
      version: 1,
    });
    const build = (mode: number) => {
      const workflow = wf(mode);
      return buildWorkflowPromptInputs(workflow, types, workflow.nodes[1], 'VAELoader', new Set([1, 2]), null);
    };
    expect(build(2).vae_name).toBe('b.safetensors');
    expect(build(0).vae_name).toEqual(['1', 0]);
  });
});

describe('a widget the saved node predates', () => {
  it('sends the value stock creates the widget with', () => {
    const workflow = { last_node_id: 1, last_link_id: 0, nodes: [], links: [], groups: [], config: {}, version: 0.4 } as Workflow;
    const types = {
      Join: {
        input: { required: { delimiter: ['STRING', { default: ', ' }] }, optional: { text_a: ['STRING', { multiline: true }], count: ['INT', {}] } },
        input_order: { required: ['delimiter'], optional: ['text_a', 'count'] },
        output: ['STRING'], output_name: ['STRING'], name: 'Join', display_name: 'Join', description: '', python_module: '', category: '',
      },
    } as unknown as NodeTypes;
    const node = makeNode(1, 'Join', { widgets_values: ['. '] });
    expect(buildWorkflowPromptInputs(workflow, types, node, 'Join', new Set([1]), null)).toEqual({ delimiter: '. ', text_a: '', count: 0 });
  });
});

describe("alekpet's Google Translate nodes", () => {
  const types = {
    GoogleTranslateTextNode: {
      input: { required: {
        from_translate: [['auto', 'en'], {}], to_translate: [['en', 'fr'], {}], manual_translate: ['BOOLEAN', {}], text: ['STRING', { multiline: true }],
      } },
      input_order: { required: ['from_translate', 'to_translate', 'manual_translate', 'text'] },
      output: ['STRING'], output_name: ['text'], name: 'GoogleTranslateTextNode', display_name: 'Google Translate', description: '', python_module: '', category: '',
    },
  } as unknown as NodeTypes;
  const workflow = { last_node_id: 1, last_link_id: 0, nodes: [], links: [], groups: [], config: {}, version: 0.4 } as Workflow;
  const prompt = (values: unknown[]) => {
    const n = makeNode(1, 'GoogleTranslateTextNode', { widgets_values: values });
    return buildWorkflowPromptInputs(workflow, types, n, n.type, new Set([1]), getNodeWidgetIndexMap(workflow, n));
  };

  it('reads text past the spliced Manual Translate button, and sends the button as stock does', () => {
    expect(prompt(['auto', 'en', false, 'Manual Trasnlate', 'a red fox'])).toEqual({ from_translate: 'auto', to_translate: 'en', manual_translate: false, 'Manual Trasnlate': 'Manual Trasnlate', text: 'a red fox' });
  });

  it('keeps schema order for a save without the button', () => {
    expect(prompt(['auto', 'en', false, 'a red fox']).text).toBe('a red fox');
  });
});

describe('a PrimitiveNode feeding a dynamicPrompts widget', () => {
  it('resolves choices and comments for a DynamicCombo child too', () => {
    const types = {
      Prompter: {
        input: { required: { mode: ['COMFY_DYNAMICCOMBO_V3', { options: [
          { key: 'custom', inputs: { required: { text: ['STRING', { multiline: true, dynamicPrompts: true }] } } },
        ] }] } },
        output: ['STRING'], output_name: ['STRING'], name: 'Prompter', display_name: 'Prompter', description: '', python_module: '', category: '',
      },
    } as unknown as NodeTypes;
    const primitive = makeNode(1, 'PrimitiveNode', { widgets_values: ['a {cat|cat} // note'], outputs: [{ name: 'STRING', type: 'STRING', links: [1] }] });
    const prompter = makeNode(2, 'Prompter', {
      widgets_values: ['custom', 'a {cat|cat} // note'],
      inputs: [{ name: 'mode.text', type: 'STRING', link: 1, widget: { name: 'mode.text' } }],
    });
    const workflow = { last_node_id: 2, last_link_id: 1, nodes: [primitive, prompter], links: [[1, 1, 0, 2, 0, 'STRING']], groups: [], config: {}, version: 0.4 } as unknown as Workflow;
    expect(buildWorkflowPromptInputs(workflow, types, prompter, 'Prompter', new Set([2]), null)['mode.text']).toBe('a cat ');
  });
});
