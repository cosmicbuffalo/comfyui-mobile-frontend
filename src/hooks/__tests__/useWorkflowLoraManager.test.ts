import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodeTypes, Workflow, WorkflowLink, WorkflowNode } from '@/api/types';
import * as api from '@/api/client';
import { buildQueuePrompt } from '@/utils/buildPromptFromWorkflow';
import { expandWorkflowSubgraphs } from '@/utils/expandWorkflowSubgraphs';
import { addUseEverywhereLinks } from '@/utils/useEverywhere';
import { validateAndNormalizeWorkflow } from '@/utils/workflowValidator';
import { createEmptyMobileLayout } from '@/utils/mobileLayout';
import { useWorkflowStore } from '../useWorkflow';
import { useLoraManagerStore } from '../useLoraManager';

function makeNode(
  id: number,
  type: string,
  overrides?: Partial<WorkflowNode>
): WorkflowNode {
  return {
    id,
    itemKey: `sk-${id}`,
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

function makeWorkflow(nodes: WorkflowNode[], links: WorkflowLink[]): Workflow {
  return {
    last_node_id: Math.max(0, ...nodes.map((n) => n.id)),
    last_link_id: Math.max(0, ...links.map((l) => l[0])),
    nodes,
    links,
    groups: [],
    config: {},
    version: 1,
    widget_idx_map: Object.fromEntries(
      nodes.map((n) => [String(n.id), { text: 0, loras: 1 }])
    ),
  };
}

const nodeTypes: NodeTypes = {
  'Lora Loader (LoraManager)': {
    input: {
      required: {
        text: ['STRING'],
        loras: ['LORAS'],
      },
      optional: {},
    },
    input_order: {
      required: ['text', 'loras'],
      optional: [],
    },
    output: ['MODEL'],
    output_name: ['MODEL'],
    name: 'Lora Loader (LoraManager)',
    display_name: 'Lora Loader (LoraManager)',
    description: '',
    python_module: '',
    category: '',
  },
  'LoRA Text Loader (LoraManager)': {
    input: {
      required: {
        lora_syntax: ['STRING'],
      },
      optional: {},
    },
    input_order: {
      required: ['lora_syntax'],
      optional: [],
    },
    output: ['STRING'],
    output_name: ['STRING'],
    name: 'LoRA Text Loader (LoraManager)',
    display_name: 'LoRA Text Loader (LoraManager)',
    description: '',
    python_module: '',
    category: '',
  },
  'TriggerWord Toggle (LoraManager)': {
    input: {
      required: {
        group_mode: ['BOOLEAN'],
        default_active: ['BOOLEAN'],
        allow_strength_adjustment: ['BOOLEAN'],
      },
      optional: {},
    },
    input_order: {
      required: ['group_mode', 'default_active', 'allow_strength_adjustment'],
      optional: [],
    },
    output: ['STRING'],
    output_name: ['STRING'],
    name: 'TriggerWord Toggle (LoraManager)',
    display_name: 'TriggerWord Toggle (LoraManager)',
    description: '',
    python_module: '',
    category: '',
  },
  CheckpointLoaderSimple: {
    input: {
      required: {
        ckpt_name: ['COMBO', { choices: ['sd15.safetensors', 'sdxl.safetensors'] }],
      },
      optional: {},
    },
    input_order: {
      required: ['ckpt_name'],
      optional: [],
    },
    output: ['MODEL'],
    output_name: ['MODEL'],
    name: 'CheckpointLoaderSimple',
    display_name: 'CheckpointLoaderSimple',
    description: '',
    python_module: '',
    category: '',
  },
};

beforeEach(() => {
  vi.restoreAllMocks();
  useLoraManagerStore.setState({ isLoraManagerAvailable: false });
  useWorkflowStore.setState({
    workflow: null,
    nodeTypes: null,
    hiddenItems: {},
    connectionHighlightModes: {},
    mobileLayout: createEmptyMobileLayout(),
    itemKeyByPointer: {},
    pointerByHierarchicalKey: {},
  });
});

describe('useWorkflow lora manager actions', () => {
  it.each([
    [
      'legacy array combo',
      ['models/main/model.safetensors'] as unknown as string,
      undefined as Record<string, unknown> | undefined,
    ],
    [
      'V3 string-typed combo',
      'COMBO',
      { options: ['models/main/model.safetensors'] },
    ],
  ])(
    'applyWidgetUpdate resolves a bare filename against a %s',
    (_label, typeOrOptions, options) => {
      // LoRA Manager sends a bare filename; it has to resolve to the full
      // option path or the queued prompt carries a value the server rejects.
      const localNodeTypes = {
        ...nodeTypes,
        CheckpointLoaderSimple: {
          ...nodeTypes.CheckpointLoaderSimple,
          input: { required: { ckpt_name: [typeOrOptions, options] }, optional: {} },
        },
      } as unknown as NodeTypes;

      const ckptNode = makeNode(2, 'CheckpointLoaderSimple', {
        widgets_values: ['models/main/model.safetensors'],
      });
      useWorkflowStore.setState({
        workflow: makeWorkflow([ckptNode], []),
        nodeTypes: localNodeTypes,
      });

      useLoraManagerStore.getState().applyWidgetUpdate({
        node_id: 2,
        graph_id: 'root',
        widget_name: 'ckpt_name',
        value: 'model.safetensors',
      });

      const next = useWorkflowStore.getState().workflow?.nodes.find((n) => n.id === 2);
      expect(Array.isArray(next?.widgets_values) ? next.widgets_values[0] : undefined)
        .toBe('models/main/model.safetensors');
    }
  );

  it('applyWidgetUpdate(text) updates text/list and syncs trigger words', () => {
    const requestTriggerWordsSpy = vi
      .spyOn(api, 'requestTriggerWords')
      .mockResolvedValue(undefined);

    const loader = makeNode(1, 'Lora Loader (LoraManager)', {
      widgets_values: ['portrait', [{ name: 'old.safetensors', strength: 1, active: true }]],
      outputs: [{ name: 'MODEL', type: 'MODEL', links: [1] }],
    });
    const trigger = makeNode(2, 'TriggerWord Toggle (LoraManager)', {
      inputs: [{ name: 'in', type: 'MODEL', link: 1 }],
      widgets_values: [true, true, false, [{ text: 'old', active: true }], 'old'],
    });

    useWorkflowStore.setState({
      workflow: makeWorkflow(
        [loader, trigger],
        [[1, 1, 0, 2, 0, 'MODEL']]
      ),
      nodeTypes,
    });

    useLoraManagerStore.getState().applyWidgetUpdate({
      node_id: 1,
      graph_id: 'root',
      widget_name: 'text',
      value: '<lora:new.safetensors:0.7>',
    });

    const nextLoader = useWorkflowStore.getState().workflow?.nodes.find((n) => n.id === 1);
    const nextLoaderValues = Array.isArray(nextLoader?.widgets_values)
      ? nextLoader.widgets_values
      : [];
    expect(nextLoaderValues[0]).toBe('<lora:new.safetensors:0.7>');
    expect(nextLoaderValues[1]).toEqual([
      { name: 'new', strength: 0.7, clipStrength: 0.7, active: true },
    ]);

    expect(requestTriggerWordsSpy).toHaveBeenCalledWith(
      ['new'],
      [{ node_id: 2, graph_id: 'root' }]
    );
  });

  it('applyWidgetUpdate(text) uses LoRA Manager widget ids when metadata widget is present', () => {
    const loader = makeNode(1, 'Lora Loader (LoraManager)', {
      properties: {
        __lm_widget_ids: ['__lm_autocomplete_meta_text', 'text', 'loras'],
      },
      widgets_values: [
        { version: 1, textWidgetName: 'text' },
        'portrait',
        [{ name: 'old', strength: 1, active: true }],
      ],
    });

    useWorkflowStore.setState({
      workflow: {
        ...makeWorkflow([loader], []),
        widget_idx_map: {},
      },
      nodeTypes,
    });

    useLoraManagerStore.getState().applyWidgetUpdate({
      node_id: 1,
      graph_id: 'root',
      widget_name: 'text',
      value: '<lora:new.safetensors:0.7>',
    });

    const nextLoader = useWorkflowStore.getState().workflow?.nodes.find((n) => n.id === 1);
    const nextLoaderValues = Array.isArray(nextLoader?.widgets_values)
      ? nextLoader.widgets_values
      : [];

    expect(nextLoaderValues[0]).toEqual({ version: 1, textWidgetName: 'text' });
    expect(nextLoaderValues[1]).toBe('<lora:new.safetensors:0.7>');
    expect(nextLoaderValues[2]).toEqual([
      { name: 'new', strength: 0.7, clipStrength: 0.7, active: true },
    ]);
  });

  it('keeps displayed text in sync with the queued text for a LoRA name containing >', async () => {
    const text = 'portrait <lora:style>detail:1>';
    const loras = [{ name: 'style>detail', strength: 0.65, active: true }];
    const loader = makeNode(1, 'Lora Loader (LoraManager)', {
      widgets_values: [text, [{ ...loras[0], strength: 1 }]],
    });
    useWorkflowStore.setState({ workflow: makeWorkflow([loader], []), nodeTypes });

    const validated = validateAndNormalizeWorkflow(makeWorkflow([
      { ...loader, widgets_values: [text, loras] },
    ], []));
    const { workflow: expanded, promptKeyMap } = expandWorkflowSubgraphs(addUseEverywhereLinks(validated, nodeTypes), nodeTypes);
    const prompt = await buildQueuePrompt(expanded, promptKeyMap, nodeTypes);
    expect(prompt['1'].inputs.text).toBe('portrait <lora:style>detail:0.65>');

    useLoraManagerStore.getState().applyWidgetUpdate({
      node_id: 1,
      graph_id: 'root',
      widget_name: 'loras',
      value: loras,
    });

    const updatedLoader = useWorkflowStore.getState().workflow?.nodes[0];
    expect(updatedLoader?.widgets_values).toEqual([prompt['1'].inputs.text, loras]);
  });

  it('applyWidgetUpdate(text) on subgraph node syncs using origin node id', () => {
    const requestTriggerWordsSpy = vi
      .spyOn(api, 'requestTriggerWords')
      .mockResolvedValue(undefined);

    const subgraphLoader = makeNode(1, 'Lora Loader (LoraManager)', {
      widgets_values: ['portrait', [{ name: 'old.safetensors', strength: 1, active: true }]],
      outputs: [{ name: 'MODEL', type: 'MODEL', links: [7] }],
    });
    const subgraphTrigger = makeNode(2, 'TriggerWord Toggle (LoraManager)', {
      inputs: [{ name: 'in', type: 'MODEL', link: 7 }],
      widgets_values: [true, true, false, [{ text: 'old', active: true }], 'old'],
    });

    const baseWorkflow = makeWorkflow([], []);
    useWorkflowStore.setState({
      workflow: {
        ...baseWorkflow,
        definitions: {
          subgraphs: [{
            id: 'sg-a',
            nodes: [subgraphLoader, subgraphTrigger],
            links: [{ id: 7, origin_id: 1, origin_slot: 0, target_id: 2, target_slot: 0, type: 'MODEL' }],
            groups: [],
          }],
        },
      },
      nodeTypes,
    });

    useLoraManagerStore.getState().applyWidgetUpdate({
      node_id: 1,
      graph_id: 'sg-a',
      widget_name: 'text',
      value: '<lora:new.safetensors:0.7>',
    });

    expect(requestTriggerWordsSpy).toHaveBeenCalledWith(
      ['new'],
      [{ node_id: 2, graph_id: 'sg-a' }]
    );
  });

  it('applyLoraCodeUpdate on LoRA Text Loader updates lora_syntax without appending a lora list', () => {
    const textLoader = makeNode(11, 'LoRA Text Loader (LoraManager)', {
      inputs: [{ name: 'lora_syntax', type: 'STRING', link: null }],
      widgets_values: ['portrait'],
    });

    useWorkflowStore.setState({
      workflow: {
        ...makeWorkflow([textLoader], []),
        widget_idx_map: {
          '11': {
            lora_syntax: 0,
          },
        },
      },
      nodeTypes,
    });

    useLoraManagerStore.setState({ isLoraManagerAvailable: true });
    useLoraManagerStore.getState().applyLoraCodeUpdate({
      node_id: 11,
      graph_id: 'root',
      lora_code: '<lora:foo:0.8>',
      mode: 'replace',
    });

    const nextNode = useWorkflowStore.getState().workflow?.nodes.find((n) => n.id === 11);
    expect(nextNode?.widgets_values).toEqual(['<lora:foo:0.8>']);
  });

  it('applyTriggerWordUpdate rebuilds trigger list and writes message widget', () => {
    const trigger = makeNode(5, 'TriggerWord Toggle (LoraManager)', {
      widgets_values: [
        false,
        false,
        true,
        [{ text: 'hello', active: false, strength: 0.2 }],
        'hello',
      ],
    });

    useWorkflowStore.setState({
      workflow: {
        ...makeWorkflow([trigger], []),
        widget_idx_map: {
          '5': {
            group_mode: 0,
            default_active: 1,
            allow_strength_adjustment: 2,
            toggle_trigger_words: 3,
            originalMessage: 4,
          },
        },
      },
      nodeTypes,
    });

    useLoraManagerStore.getState().applyTriggerWordUpdate({
      node_id: 5,
      graph_id: 'root',
      message: 'hello,world',
    });

    const next = useWorkflowStore.getState().workflow?.nodes.find((n) => n.id === 5);
    const nextValues = Array.isArray(next?.widgets_values) ? next.widgets_values : [];
    expect(nextValues[3]).toEqual([
      { text: 'hello', active: false, strength: 0.2 },
      { text: 'world', active: false, strength: null },
    ]);
    expect(nextValues[4]).toBe('hello,world');
  });

  it('syncTriggerWordsForNode targets graph-aware node references', () => {
    const requestTriggerWordsSpy = vi
      .spyOn(api, 'requestTriggerWords')
      .mockResolvedValue(undefined);

    const rootLoader = makeNode(1, 'Lora Loader (LoraManager)', {
      widgets_values: ['root', [{ name: 'root.safetensors', strength: 1, active: true }]],
    });
    const subgraphLoader = makeNode(1, 'Lora Loader (LoraManager)', {
      itemKey: 'sk-sg-1',
      widgets_values: ['sg', [{ name: 'sg.safetensors', strength: 1, active: true }]],
      outputs: [{ name: 'MODEL', type: 'MODEL', links: [7] }],
    });
    const subgraphTrigger = makeNode(2, 'TriggerWord Toggle (LoraManager)', {
      itemKey: 'sk-sg-2',
      inputs: [{ name: 'in', type: 'MODEL', link: 7 }],
      widgets_values: [true, true, false, [{ text: 'sg', active: true }], 'sg'],
    });

    const baseWorkflow = makeWorkflow([rootLoader], []);
    useWorkflowStore.setState({
      workflow: {
        ...baseWorkflow,
        definitions: {
          subgraphs: [{
            id: 'sg-a',
            nodes: [subgraphLoader, subgraphTrigger],
            links: [{ id: 7, origin_id: 1, origin_slot: 0, target_id: 2, target_slot: 0, type: 'MODEL' }],
            groups: [],
          }],
        },
      },
      nodeTypes,
    });

    useLoraManagerStore.getState().syncTriggerWordsForNode(1, 'sg-a');

    expect(requestTriggerWordsSpy).toHaveBeenCalledWith(
      ['sg.safetensors'],
      [{ node_id: 2, graph_id: 'sg-a' }]
    );
  });

  it('registerLoraManagerNodes sends lora and checkpoint-capable nodes', async () => {
    const registerSpy = vi
      .spyOn(api, 'registerLoraManagerNodes')
      .mockResolvedValue(undefined);

    const loraNode = makeNode(1, 'Lora Loader (LoraManager)', {
      properties: { title: 'My LoRA Node' },
      widgets_values: ['prompt', []],
    });
    const ckptNode = makeNode(2, 'CheckpointLoaderSimple', {
      widgets_values: ['sd15.safetensors'],
    });
    const subgraphLora = makeNode(9, 'Lora Loader (LoraManager)', {
      itemKey: 'sk-sg-9',
      widgets_values: ['prompt', []],
    });

    const baseWorkflow = makeWorkflow([loraNode, ckptNode], []);
    useWorkflowStore.setState({
      workflow: {
        ...baseWorkflow,
        definitions: {
          subgraphs: [{
            id: 'sg-1',
            nodes: [subgraphLora],
            links: [],
            groups: [],
          }],
        },
      },
      nodeTypes,
    });

    await useLoraManagerStore.getState().registerLoraManagerNodes();

    expect(registerSpy).toHaveBeenCalledTimes(1);
    const payload = registerSpy.mock.calls[0][0];
    expect(payload).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          node_id: 1,
          graph_id: 'root',
          title: 'My LoRA Node',
          capabilities: expect.objectContaining({
            supports_lora: true,
            widget_names: expect.arrayContaining(['text', 'loras']),
          }),
        }),
        expect.objectContaining({
          node_id: 2,
          graph_id: 'root',
          capabilities: expect.objectContaining({
            supports_lora: false,
            widget_names: expect.arrayContaining(['ckpt_name']),
          }),
        }),
        expect.objectContaining({
          node_id: 9,
          graph_id: 'sg-1',
          title: 'Lora Loader (LoraManager)',
          capabilities: expect.objectContaining({
            supports_lora: true,
            widget_names: expect.arrayContaining(['text', 'loras']),
          }),
        }),
      ])
    );
  });

  it('registerLoraManagerNodes includes subgraph names, mode, and excludes phantom lora widgets for text loaders', async () => {
    const registerSpy = vi
      .spyOn(api, 'registerLoraManagerNodes')
      .mockResolvedValue(undefined);

    const subgraphTextLoader = makeNode(11, 'LoRA Text Loader (LoraManager)', {
      itemKey: 'sk-sg-11',
      mode: 4,
      inputs: [{ name: 'lora_syntax', type: 'STRING', link: null }],
      widgets_values: ['<lora:foo:0.8>'],
    });

    const baseWorkflow = makeWorkflow([], []);
    useWorkflowStore.setState({
      workflow: {
        ...baseWorkflow,
        definitions: {
          subgraphs: [{
            id: 'sg-style',
            name: 'Style Loras',
            nodes: [subgraphTextLoader],
            links: [],
            groups: [],
          }],
        },
      },
      nodeTypes,
    });

    useLoraManagerStore.setState({ isLoraManagerAvailable: true });
    await useLoraManagerStore.getState().registerLoraManagerNodes();

    expect(registerSpy).toHaveBeenCalledTimes(1);
    const payload = registerSpy.mock.calls[0]?.[0] ?? [];
    expect(payload).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          node_id: 11,
          graph_id: 'sg-style',
          graph_name: 'Style Loras',
          mode: 4,
          widget_names: ['lora_syntax'],
          capabilities: expect.objectContaining({
            supports_lora: true,
            widget_names: ['lora_syntax'],
          }),
        }),
      ])
    );
  });
});
