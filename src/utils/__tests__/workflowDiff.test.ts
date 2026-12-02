import { describe, expect, it } from 'vitest';
import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import {
  collectQueueSeeds,
  computeQueueWorkflowDiff,
  migrateWorkflowDiff,
  WORKFLOW_DIFF_VERSION,
  nonSeedWidgetsDiffer,
  selectDiffBase,
  withoutSeedFieldChanges,
  wordDiff,
} from '../workflowDiff';

function mkNode(p: Partial<WorkflowNode> & { id: number; type: string }): WorkflowNode {
  const base = {
    pos: [0, 0] as [number, number],
    size: [0, 0] as [number, number],
    flags: {},
    mode: 0,
    inputs: [],
    outputs: [],
    properties: {},
    widgets_values: [] as unknown[],
  };
  return { ...base, ...p, order: p.order ?? p.id } as WorkflowNode;
}

function mkWf(
  nodes: WorkflowNode[],
  widgetIdxMap?: Record<string, Record<string, number>>,
): Workflow {
  return {
    last_node_id: 0,
    last_link_id: 0,
    nodes,
    links: [],
    groups: [],
    config: {},
    version: 0.4,
    widget_idx_map: widgetIdxMap,
  };
}

// A node with a prompt and a number, which a subgraph can promote.
const INNER_TYPES = {
  Inner: {
    name: 'Inner', display_name: 'Inner', description: '', python_module: '', category: 'test',
    input: { required: { text: ['STRING', { multiline: true }], steps: ['INT', {}] }, optional: {} },
    input_order: { required: ['text', 'steps'], optional: [] },
    output: [], output_name: [], output_node: true,
  },
} as unknown as NodeTypes;

const WIDGET_MAP = {
  '1': { text: 0 },
  '2': { text: 0 },
  '3': { seed: 0, steps: 1 },
};

function baseWorkflow(): Workflow {
  return mkWf(
    [
      mkNode({ id: 1, type: 'CLIPTextEncode', title: 'Positive', widgets_values: ['a cat'] }),
      mkNode({ id: 2, type: 'CLIPTextEncode', title: 'Negative', widgets_values: ['blurry'] }),
      mkNode({ id: 3, type: 'KSampler', title: 'Sampler', widgets_values: [123, 20] }),
    ],
    WIDGET_MAP,
  );
}

function editedWorkflow(): Workflow {
  return mkWf(
    [
      mkNode({ id: 1, type: 'CLIPTextEncode', title: 'Positive', widgets_values: ['a big cat'] }),
      mkNode({ id: 2, type: 'CLIPTextEncode', title: 'Negative', widgets_values: ['blurry'] }),
      mkNode({ id: 3, type: 'KSampler', title: 'Sampler', widgets_values: [123, 25] }),
    ],
    WIDGET_MAP,
  );
}

describe('wordDiff', () => {
  it('returns a single equal segment for identical text', () => {
    expect(wordDiff('same text', 'same text')).toEqual([{ type: 'equal', text: 'same text' }]);
  });

  it('marks inserted words as added while preserving whitespace', () => {
    const segments = wordDiff('a cat', 'a big cat');
    expect(segments).toEqual([
      { type: 'equal', text: 'a ' },
      { type: 'added', text: 'big ' },
      { type: 'equal', text: 'cat' },
    ]);
    // equal + added reconstruct the full current text.
    const reconstructed = segments
      .filter((s) => s.type !== 'removed')
      .map((s) => s.text)
      .join('');
    expect(reconstructed).toBe('a big cat');
  });

  it('marks removed words', () => {
    const segments = wordDiff('soft warm light', 'warm light');
    expect(segments).toEqual([
      { type: 'removed', text: 'soft ' },
      { type: 'equal', text: 'warm light' },
    ]);
  });

  it('treats a from-empty change as fully added', () => {
    expect(wordDiff('', 'brand new')).toEqual([{ type: 'added', text: 'brand new' }]);
  });

  it('splits trailing punctuation so the word itself stays equal', () => {
    expect(wordDiff('a cat', 'a cat,')).toEqual([
      { type: 'equal', text: 'a cat' },
      { type: 'added', text: ',' },
    ]);
  });

  it('diffs only the changed punctuation, not the attached word', () => {
    expect(wordDiff('a cat.', 'a cat,')).toEqual([
      { type: 'equal', text: 'a cat' },
      { type: 'removed', text: '.' },
      { type: 'added', text: ',' },
    ]);
  });

  it('keeps internal apostrophes and hyphens as part of the word', () => {
    expect(wordDiff("a well-known cat", "a well-known dog")).toEqual([
      { type: 'equal', text: 'a well-known ' },
      { type: 'removed', text: 'cat' },
      { type: 'added', text: 'dog' },
    ]);
  });

  it('diffs a one-word change in a very long prompt as just that word', () => {
    const filler = Array.from({ length: 5000 }, (_, i) => `word${i}`).join(' ');
    const segments = wordDiff(`${filler} dark blue coat ${filler}`, `${filler} grey coat ${filler}`);
    expect(segments.filter((s) => s.type !== 'equal')).toEqual([
      { type: 'removed', text: 'dark blue' },
      { type: 'added', text: 'grey' },
    ]);
  });

  it('reads a rewritten phrase as one removal and one addition', () => {
    expect(wordDiff('a blue wool coat on a hook', 'a green silk scarf on a hook')).toEqual([
      { type: 'equal', text: 'a ' },
      { type: 'removed', text: 'blue wool coat' },
      { type: 'added', text: 'green silk scarf' },
      { type: 'equal', text: ' on a hook' },
    ]);
  });

  it('handles empty text on either side', () => {
    expect(wordDiff('', '')).toEqual([]);
    expect(wordDiff('soft light', '')).toEqual([{ type: 'removed', text: 'soft light' }]);
  });

  it('shows a spacing-only change as just the spacing', () => {
    expect(wordDiff('a  cat', 'a cat')).toEqual([
      { type: 'equal', text: 'a' },
      { type: 'removed', text: '  ' },
      { type: 'added', text: ' ' },
      { type: 'equal', text: 'cat' },
    ]);
    expect(wordDiff('a cat\n', 'a cat\n\n').filter((s) => s.type !== 'equal')).toEqual([
      { type: 'removed', text: '\n' },
      { type: 'added', text: '\n\n' },
    ]);
  });

  it('diffs a prompt weight down to the digit that changed', () => {
    expect(wordDiff('(red coat:1.2), soft light', '(red coat:1.4), soft light')).toEqual([
      { type: 'equal', text: '(red coat:1.' },
      { type: 'removed', text: '2' },
      { type: 'added', text: '4' },
      { type: 'equal', text: '), soft light' },
    ]);
    expect(wordDiff('<lora:style_v2:0.8> a cat', '<lora:style_v2:0.6> a cat').filter((s) => s.type !== 'equal'))
      .toEqual([{ type: 'removed', text: '8' }, { type: 'added', text: '6' }]);
  });

  it('diffs Chinese and Japanese by character, not as one unspaced word', () => {
    expect(wordDiff('一只红色的猫坐在垫子上', '一只蓝色的猫坐在垫子上')).toEqual([
      { type: 'equal', text: '一只' },
      { type: 'removed', text: '红' },
      { type: 'added', text: '蓝' },
      { type: 'equal', text: '色的猫坐在垫子上' },
    ]);
    expect(wordDiff('赤い猫と犬', '青い猫と犬').filter((s) => s.type !== 'equal'))
      .toEqual([{ type: 'removed', text: '赤' }, { type: 'added', text: '青' }]);
  });

  it('keeps emoji whole', () => {
    expect(wordDiff('a 🦊 on a mat', 'a 🐱 on a mat')).toEqual([
      { type: 'equal', text: 'a ' },
      { type: 'removed', text: '🦊' },
      { type: 'added', text: '🐱' },
      { type: 'equal', text: ' on a mat' },
    ]);
  });

  it('replaces wholesale two long prompts that share no token', () => {
    const before = Array.from({ length: 3000 }, (_, i) => `a${i}`).join('_');
    const after = Array.from({ length: 3000 }, (_, i) => `b${i}`).join('-');
    expect(wordDiff(before, after)).toEqual([
      { type: 'removed', text: before },
      { type: 'added', text: after },
    ]);
  });

  it('finds every one of many edits scattered through a long prompt', () => {
    const base = Array.from({ length: 4000 }, (_, i) => `w${i}`);
    const edited = base.map((word, i) => (i % 500 === 250 ? `x${i}` : word));
    const changes = wordDiff(base.join(' '), edited.join(' ')).filter((s) => s.type !== 'equal');
    expect(changes).toEqual(base.flatMap((word, i) => (i % 500 === 250
      ? [{ type: 'removed', text: word }, { type: 'added', text: `x${i}` }]
      : [])));
  });

  it('keeps a shared phrase between two edits when it outweighs one of them', () => {
    expect(wordDiff('big red cat on a mat', 'small blue dog on a rug')).toEqual([
      { type: 'removed', text: 'big red cat' },
      { type: 'added', text: 'small blue dog' },
      { type: 'equal', text: ' on a ' },
      { type: 'removed', text: 'mat' },
      { type: 'added', text: 'rug' },
    ]);
  });

  it('leaves no unchanged stretch that is shorter than the edits on both sides of it', () => {
    let state = 99;
    const rand = (n: number) => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % n;
    };
    const vocab = ['red', 'cat', 'on', 'a', 'mat', ',', 'soft', 'light', '猫', '🦊', '\n'];
    for (let trial = 0; trial < 1000; trial++) {
      const make = () => Array.from({ length: rand(30) }, () => vocab[rand(vocab.length)]).join(' ');
      const segments = wordDiff(make(), make());
      // An edit run is the removed+added between two equal segments.
      const runs: Array<{ equal: string } | { size: number }> = [];
      for (const segment of segments) {
        const last = runs[runs.length - 1];
        if (segment.type === 'equal') runs.push({ equal: segment.text });
        else if (last && 'size' in last) last.size = Math.max(last.size, segment.text.length);
        else runs.push({ size: segment.text.length });
      }
      runs.forEach((run, i) => {
        const prev = runs[i - 1];
        const next = runs[i + 1];
        if (!('equal' in run) || !prev || !next || !('size' in prev) || !('size' in next)) return;
        expect(run.equal.length > prev.size || run.equal.length > next.size).toBe(true);
      });
    }
  });

  it('reconstructs both texts for random pairs of every shape', () => {
    // mulberry32: a fixed seed keeps failures reproducible.
    let state = 12345;
    const rand = (n: number) => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return (((t ^ (t >>> 14)) >>> 0) % n);
    };
    const words = ['red', 'cat', 'on', 'a', 'mat', ',', 'soft'];
    for (let trial = 0; trial < 2000; trial++) {
      const make = () => Array.from({ length: rand(16) }, () => words[rand(words.length)]).join(' ');
      const before = make();
      const after = make();
      const segments = wordDiff(before, after);
      expect(segments.filter((s) => s.type !== 'added').map((s) => s.text).join('')).toBe(before);
      expect(segments.filter((s) => s.type !== 'removed').map((s) => s.text).join('')).toBe(after);
      segments.forEach((s, i) => {
        expect(s.text).not.toBe('');
        if (i > 0) expect(s.type).not.toBe(segments[i - 1].type);
      });
    }
  });
});

describe('computeQueueWorkflowDiff', () => {
  it('returns all prompts sorted by label with inline diffs and node-field changes', () => {
    const diff = computeQueueWorkflowDiff(baseWorkflow(), editedWorkflow());

    // Prompts: every text node, sorted by label (Negative before Positive).
    expect(diff.prompts.map((p) => p.label)).toEqual(['Negative', 'Positive']);
    const negative = diff.prompts.find((p) => p.label === 'Negative')!;
    const positive = diff.prompts.find((p) => p.label === 'Positive')!;
    expect(negative.changed).toBe(false);
    expect(positive.changed).toBe(true);
    expect(positive.segments).toEqual([
      { type: 'equal', text: 'a ' },
      { type: 'added', text: 'big ' },
      { type: 'equal', text: 'cat' },
    ]);

    // Non-prompt node field change rendered as old -> new.
    expect(diff.nodeChanges).toHaveLength(1);
    expect(diff.nodeChanges[0]).toMatchObject({
      label: 'Sampler',
      changes: [{ field: 'steps', before: '20', after: '25' }],
    });
  });

  it('uses the node label (title) for prompt grouping', () => {
    const diff = computeQueueWorkflowDiff(baseWorkflow(), editedWorkflow());
    expect(diff.prompts.every((p) => p.label === 'Positive' || p.label === 'Negative')).toBe(true);
  });

  it('shows full prompt text with no highlights and no node changes when base is null', () => {
    const diff = computeQueueWorkflowDiff(null, editedWorkflow());
    expect(diff.nodeChanges).toHaveLength(0);
    const positive = diff.prompts.find((p) => p.label === 'Positive')!;
    expect(positive.changed).toBe(false);
    expect(positive.segments).toEqual([{ type: 'equal', text: 'a big cat' }]);
  });
});

// widget_idx_map marks node 3's widget 0 as 'seed', so it is ignored by the
// non-seed change detection.
function wf(text: string, steps: number, seed: number): Workflow {
  return mkWf(
    [
      mkNode({ id: 1, type: 'CLIPTextEncode', title: 'Positive', widgets_values: [text] }),
      mkNode({ id: 2, type: 'CLIPTextEncode', title: 'Negative', widgets_values: ['blurry'] }),
      mkNode({ id: 3, type: 'KSampler', title: 'Sampler', widgets_values: [seed, steps] }),
    ],
    WIDGET_MAP,
  );
}

describe('subgraph placeholder labels', () => {
  // A placeholder's `type` is its definition's UUID. Untitled instances used to
  // read as that raw UUID in the preview, which names nothing to a reader.
  function placeholderWorkflow(
    steps: number,
    title?: string,
    instanceNumber?: number,
  ): Workflow {
    return {
      ...mkWf([
        mkNode({
          id: 814,
          type: 'a-subgraph-uuid',
          title,
          properties: instanceNumber === undefined
            ? {}
            : { mobileInstanceNumber: instanceNumber },
          widgets_values: [steps],
        }),
      ]),
      definitions: {
        subgraphs: [{
          id: 'a-subgraph-uuid',
          name: 'Section {n}',
          inputs: [{ name: 'steps', type: 'INT' }],
          nodes: [mkNode({
            id: 1,
            type: 'Inner',
            title: 'Sampler',
            inputs: [{ name: 'steps', type: 'INT', widget: { name: 'steps' }, link: 1 }] as never,
            widgets_values: ['', 0],
          })],
          links: [{ id: 1, origin_id: -10, origin_slot: 0, target_id: 1, target_slot: 0, type: 'INT' }],
        }],
      },
    } as unknown as Workflow;
  }
  const labelsOf = (a: Workflow, b: Workflow) =>
    computeQueueWorkflowDiff(a, b, INNER_TYPES).nodeChanges.map((change) => change.label);

  it('names an untitled instance after its definition, {n} resolved', () => {
    expect(labelsOf(placeholderWorkflow(1, undefined, 3), placeholderWorkflow(2, undefined, 3))).toEqual(['Section 3 / Sampler']);
  });

  it('drops the {n} token when the instance carries no number', () => {
    expect(labelsOf(placeholderWorkflow(1), placeholderWorkflow(2))).toEqual(['Section / Sampler']);
  });

  it('still prefers a title the user set on the instance', () => {
    expect(labelsOf(placeholderWorkflow(1, 'Opening shot', 3), placeholderWorkflow(2, 'Opening shot', 3))).toEqual(['Opening shot / Sampler']);
  });
});

describe('subgraph placeholder prompts', () => {
  // The placeholder's widgets_values are its promoted boundary inputs; the
  // boundary names them, so a promoted `prompt` is diffed like any prompt.
  function promptPlaceholder(prompt: string, steps: number): Workflow {
    return {
      ...mkWf([mkNode({ id: 9, type: 'a-subgraph-uuid', title: 'Text to image', widgets_values: [prompt, steps] })]),
      definitions: {
        subgraphs: [{
          id: 'a-subgraph-uuid',
          name: 'Text to image',
          inputs: [{ name: 'prompt', type: 'STRING' }, { name: 'steps', type: 'INT' }],
          nodes: [{
            id: 1,
            type: 'Inner',
            title: 'Text to image',
            widgets_values: ['', 0],
            inputs: [
              { name: 'text', type: 'STRING', widget: { name: 'text' }, link: 1 },
              { name: 'steps', type: 'INT', widget: { name: 'steps' }, link: 2 },
            ],
          }],
          links: [
            { id: 1, origin_id: -10, origin_slot: 0, target_id: 1, target_slot: 0, type: 'STRING' },
            { id: 2, origin_id: -10, origin_slot: 1, target_id: 1, target_slot: 1, type: 'INT' },
          ],
        }],
      },
    } as unknown as Workflow;
  }

  it('word-diffs the promoted prompt and still reports its other fields', () => {
    const diff = computeQueueWorkflowDiff(
      promptPlaceholder('a dark blue coat', 8),
      promptPlaceholder('a grey coat', 10),
      INNER_TYPES,
    );
    expect(diff.prompts).toHaveLength(1);
    expect(diff.prompts[0].segments).toEqual([
      { type: 'equal', text: 'a ' },
      { type: 'removed', text: 'dark blue' },
      { type: 'added', text: 'grey' },
      { type: 'equal', text: ' coat' },
    ]);
    expect(diff.nodeChanges).toEqual([
      expect.objectContaining({ changes: [{ field: 'steps', before: '8', after: '10' }] }),
    ]);
  });

  it('reads the prompt from where proxyWidgets puts it when that differs from the boundary order', () => {
    // A widget reached straight inside the subgraph comes first, so the
    // boundary `prompt` value sits at index 1, not 0.
    const withProxy = (prompt: string) => {
      const workflow = promptPlaceholder(prompt, 8);
      const node = workflow.nodes[0];
      node.properties = { proxyWidgets: [['1', 'seed'], ['-1', 'prompt'], ['-1', 'steps']] };
      node.widgets_values = [42, prompt, 8];
      return workflow;
    };
    const diff = computeQueueWorkflowDiff(withProxy('a dark blue coat'), withProxy('a grey coat'), INNER_TYPES);
    expect(diff.prompts[0].segments.filter((s) => s.type !== 'equal')).toEqual([
      { type: 'removed', text: 'dark blue' },
      { type: 'added', text: 'grey' },
    ]);
    expect(diff.nodeChanges).toEqual([]);
  });

  it('skips a bypassed subgraph node, like any bypassed node', () => {
    const bypassed = (prompt: string) => {
      const workflow = promptPlaceholder(prompt, 8);
      workflow.nodes[0].mode = 4;
      return workflow;
    };
    expect(computeQueueWorkflowDiff(bypassed('a dark blue coat'), bypassed('a grey coat'), INNER_TYPES))
      .toMatchObject({ prompts: [], nodeChanges: [] });
  });

  it('upgrades a version 1 diff that recorded the prompt as a whole-text field change', () => {
    const v1 = {
      prompts: [],
      nodeChanges: [{
        nodeId: '9',
        label: 'Text to image',
        order: 9,
        changes: [
          { field: 'widget 0', before: 'a dark blue coat', after: 'a grey coat' },
          { field: 'widget 1', before: '8', after: '10' },
        ],
      }],
      seeds: [{ nodeId: '9:3', label: 'Text to image', field: 'seed', value: 7 }],
    };
    const migrated = migrateWorkflowDiff(v1, promptPlaceholder('a grey coat', 10), INNER_TYPES);
    expect(migrated).toEqual({
      ...computeQueueWorkflowDiff(promptPlaceholder('a dark blue coat', 8), promptPlaceholder('a grey coat', 10), INNER_TYPES),
      seeds: v1.seeds,
    });
    expect(migrated.version).toBe(WORKFLOW_DIFF_VERSION);
  });
});

describe('text fields beyond the first prompt', () => {
  const POS = 'a portrait of a fox girl with big fluffy ears, soft window light';
  const NEG = 'blurry, low quality, extra fingers, watermark, jpeg artifacts';

  // A sampler-style node with two prompt widgets, a caption and a combo.
  function textNode(values: { prompt: string; negative_prompt: string; caption: string; text_encoder: string; steps: number }): Workflow {
    return mkWf(
      [mkNode({ id: 7, type: 'TextToImage', title: 'Generate', widgets_values: [values.prompt, values.negative_prompt, values.caption, values.text_encoder, values.steps] })],
      { '7': { prompt: 0, negative_prompt: 1, caption: 2, text_encoder: 3, steps: 4 } },
    );
  }
  const before = { prompt: POS, negative_prompt: NEG, caption: 'short', text_encoder: 'clip_l.safetensors', steps: 8 };

  it('word-diffs every prompt widget of a node, each under its own label', () => {
    const diff = computeQueueWorkflowDiff(
      textNode(before),
      textNode({ ...before, prompt: POS.replace('soft', 'warm'), negative_prompt: NEG.replace('watermark', 'text') }),
    );
    expect(diff.prompts.map((p) => [p.field, p.label, p.changed])).toEqual([
      ['prompt', 'Generate · prompt', true],
      ['negative_prompt', 'Generate · negative_prompt', true],
    ]);
    expect(diff.prompts.map((p) => p.segments.filter((s) => s.type !== 'equal').map((s) => s.text))).toEqual([
      ['soft', 'warm'],
      ['watermark', 'text'],
    ]);
    expect(diff.nodeChanges).toEqual([]);
  });

  it('labels a lone prompt widget with just the node', () => {
    const diff = computeQueueWorkflowDiff(baseWorkflow(), editedWorkflow());
    expect(diff.prompts.map((p) => [p.field, p.label])).toEqual([['text', 'Negative'], ['text', 'Positive']]);
  });

  it('takes numbered and _prompt names as prompts, but not a combo named text_encoder', () => {
    const wf = (prompt2: string, system: string, encoder: string) => mkWf(
      [mkNode({ id: 8, type: 'Chat', title: 'Chat', widgets_values: [prompt2, system, encoder] })],
      { '8': { prompt_2: 0, system_prompt: 1, text_encoder: 2 } },
    );
    const diff = computeQueueWorkflowDiff(wf('a cat', 'be brief', 'clip_l.safetensors'), wf('a dog', 'be brief', 't5xxl.safetensors'));
    expect(diff.prompts.map((p) => p.field)).toEqual(['prompt_2', 'system_prompt']);
    expect(diff.nodeChanges[0].changes).toEqual([
      { field: 'text_encoder', before: 'clip_l.safetensors', after: 't5xxl.safetensors' },
    ]);
  });

  it('word-diffs a long text field that is not a prompt, and leaves short values as old -> new', () => {
    const caption = 'a fox girl sitting on a mossy log in the forest at dawn';
    const diff = computeQueueWorkflowDiff(
      textNode({ ...before, caption }),
      textNode({ ...before, caption: caption.replace('dawn', 'dusk'), steps: 10 }),
    );
    const [captionChange, stepsChange] = diff.nodeChanges[0].changes;
    expect(captionChange.field).toBe('caption');
    expect(captionChange.segments?.filter((s) => s.type !== 'equal')).toEqual([
      { type: 'removed', text: 'dawn' },
      { type: 'added', text: 'dusk' },
    ]);
    expect(stepsChange).toEqual({ field: 'steps', before: '8', after: '10' });
  });

  it('word-diffs a text field that grew long from a short value', () => {
    const diff = computeQueueWorkflowDiff(
      textNode(before),
      textNode({ ...before, caption: 'short, then a much longer description of the scene' }),
    );
    expect(diff.nodeChanges[0].changes[0].segments).toEqual([
      { type: 'equal', text: 'short' },
      { type: 'added', text: ', then a much longer description of the scene' },
    ]);
  });

  it('upgrades a version 2 diff that showed the second prompt as old -> new', () => {
    const after = { ...before, prompt: POS.replace('soft', 'warm'), negative_prompt: NEG.replace('watermark', 'text') };
    const current = computeQueueWorkflowDiff(textNode(before), textNode(after));
    // What version 2 recorded: the first prompt with no field, the second as a field change.
    const v2 = {
      version: 2,
      prompts: [{ ...current.prompts[0], field: undefined, label: 'Generate' }],
      nodeChanges: [{ nodeId: '7', label: 'Generate', order: 7, changes: [{ field: 'negative_prompt', before: NEG, after: after.negative_prompt }] }],
    };
    expect(migrateWorkflowDiff(v2, textNode(after), null)).toEqual(current);
  });
});

describe('migrateWorkflowDiff', () => {
  it('ignores a recorded change on a node the queued workflow no longer has', () => {
    const v1 = {
      prompts: [],
      nodeChanges: [{ nodeId: '99', label: 'Gone', order: 99, changes: [{ field: 'widget 0', before: 'a', after: 'b' }] }],
    };
    expect(migrateWorkflowDiff(v1, editedWorkflow(), null)).toEqual(
      computeQueueWorkflowDiff(editedWorkflow(), editedWorkflow()),
    );
  });

  it('restores object-shaped widget values by key', () => {
    const wf = (style: string) => mkWf([
      mkNode({ id: 5, type: 'StylePicker', title: 'Style', widgets_values: { style, strength: 1 } as never }),
    ]);
    const recorded = computeQueueWorkflowDiff(wf('watercolor'), wf('ink'));
    expect(recorded.nodeChanges[0].changes).toEqual([{ field: 'style', before: 'watercolor', after: 'ink' }]);
    expect(migrateWorkflowDiff({ ...recorded, version: undefined }, wf('ink'), null)).toEqual(recorded);
  });

  it('keeps a prompt node that was new in that run as all added', () => {
    const recorded = computeQueueWorkflowDiff(mkWf([]), editedWorkflow());
    expect(recorded.prompts.every((p) => p.segments.every((s) => s.type === 'added'))).toBe(true);
    expect(migrateWorkflowDiff({ ...recorded, version: undefined }, editedWorkflow(), null)).toEqual(recorded);
  });

  it('leaves a version 1 diff the old logic already got right as it was', () => {
    const recorded = computeQueueWorkflowDiff(baseWorkflow(), editedWorkflow());
    const v1 = { ...recorded, version: undefined };
    expect(migrateWorkflowDiff(v1, editedWorkflow(), null)).toEqual(recorded);
  });
});

describe('widget edits inside subgraph definitions', () => {
  function nestedPrompt(prompt: string): Workflow {
    return {
      ...mkWf([mkNode({ id: 9, type: 'a-subgraph-uuid', title: 'Group' })]),
      definitions: {
        subgraphs: [{
          id: 'a-subgraph-uuid',
          name: 'Group',
          inputs: [],
          outputs: [],
          nodes: [mkNode({ id: 40, type: 'CLIPTextEncode', title: 'Inner prompt', widgets_values: [prompt] })],
          links: [],
          widget_idx_map: undefined,
        }],
      },
      widget_idx_map: { '40': { text: 0 } },
    } as unknown as Workflow;
  }

  it('shows a prompt edited on an unpromoted node inside a subgraph', () => {
    const diff = computeQueueWorkflowDiff(nestedPrompt('blue fox'), nestedPrompt('red fox'));
    expect(diff.prompts).toHaveLength(1);
    expect(diff.prompts[0].label).toBe('Group / Inner prompt');
    expect(diff.prompts[0].changed).toBe(true);
  });

  it('gives a nested entry the execution id the Run sends it under', () => {
    const diff = computeQueueWorkflowDiff(nestedPrompt('blue fox'), nestedPrompt('red fox'));
    expect(diff.prompts[0].nodeId).toBe('9:40');
  });

  it('keeps a linked nested widget when the placeholder holds no value for it', () => {
    // A sparse placeholder sends the inner node's own saved value.
    const linked = (prompt: string) => {
      const wf = nestedPrompt(prompt);
      const inner = wf.definitions!.subgraphs![0].nodes![0];
      inner.inputs = [{ name: 'text', type: 'STRING', link: 3, widget: { name: 'text' } }] as never;
      return wf;
    };
    const diff = computeQueueWorkflowDiff(linked('blue fox'), linked('red fox'));
    expect(diff.prompts.map((p) => [p.nodeId, p.changed])).toEqual([['9:40', true]]);
  });

  it('counts a nested widget edit as an intentional change', () => {
    expect(nonSeedWidgetsDiffer(nestedPrompt('blue fox'), nestedPrompt('red fox'))).toBe(true);
    expect(nonSeedWidgetsDiffer(nestedPrompt('blue fox'), nestedPrompt('blue fox'))).toBe(false);
  });
});

describe('nonSeedWidgetsDiffer', () => {
  it('ignores seed-only differences', () => {
    expect(nonSeedWidgetsDiffer(wf('a cat', 20, 111), wf('a cat', 20, 222))).toBe(false);
  });

  it('detects prompt text changes', () => {
    expect(nonSeedWidgetsDiffer(wf('a cat', 20, 111), wf('a dog', 20, 111))).toBe(true);
  });

  it('detects non-seed widget (steps) changes', () => {
    expect(nonSeedWidgetsDiffer(wf('a cat', 20, 111), wf('a cat', 25, 111))).toBe(true);
  });
});

describe('selectDiffBase (enqueue-time base rule)', () => {
  const original = wf('a cat', 20, 1);

  it('diffs the first enqueue against the original/persisted workflow', () => {
    const { base, nextDiffBase } = selectDiffBase(wf('a big cat', 20, 111), null, null, original);
    expect(base).toBe(original);
    expect(nextDiffBase).toBeNull();
  });

  it('keeps the original base across repeated enqueues that only change the seed', () => {
    // First enqueue recorded "a big cat" with seed 111; re-enqueue with seed 222.
    const first = wf('a big cat', 20, 111);
    const second = wf('a big cat', 20, 222);
    const { base, nextDiffBase } = selectDiffBase(second, first, null, original);
    expect(base).toBe(original); // still diffs the text change against the original
    expect(nextDiffBase).toBeNull(); // base did not advance
  });

  it('advances the base to the last enqueued snapshot after a non-seed change', () => {
    const lastEnqueued = wf('a big cat', 20, 222);
    const current = wf('a big cat', 30, 333); // steps changed (non-seed)
    const { base, nextDiffBase } = selectDiffBase(current, lastEnqueued, null, original);
    expect(base).toBe(lastEnqueued);
    expect(nextDiffBase).toBe(lastEnqueued);
  });

  it('keeps the advanced base across later seed-only re-enqueues', () => {
    const advancedBase = wf('a big cat', 20, 222);
    const lastEnqueued = wf('a big cat', 30, 333);
    const current = wf('a big cat', 30, 444); // only seed changed since last enqueue
    const { base } = selectDiffBase(current, lastEnqueued, advancedBase, original);
    expect(base).toBe(advancedBase);
  });
});

describe('collectQueueSeeds', () => {
  // The canonical workflow the prompt was built from: a top-level sampler and a
  // subgraph placeholder (node 50) whose definition holds an inner sampler.
  const workflow: Workflow = {
    ...mkWf([
      mkNode({ id: 3, type: 'KSampler', title: 'Sampler' }),
      mkNode({ id: 50, type: 'a-subgraph-uuid', title: 'Video model' }),
    ]),
    definitions: {
      subgraphs: [{
        id: 'a-subgraph-uuid',
        name: 'Video model',
        nodes: [mkNode({ id: 7, type: 'KSampler', title: 'High noise' })],
        links: [],
      }],
    },
  } as Workflow;

  it('reads the seed each node actually ran with off the built prompt', () => {
    const seeds = collectQueueSeeds(
      {
        '3': { class_type: 'KSampler', inputs: { seed: 987, steps: 20 } },
        '50:7': { class_type: 'KSampler', inputs: { noise_seed: 4242 } },
      },
      workflow,
    );

    expect(seeds).toEqual([
      { nodeId: '3', label: 'Sampler', field: 'seed', value: 987 },
      // Named after the placeholder as well, so two samplers inside the same
      // subgraph stay tellable apart.
      { nodeId: '50:7', label: 'Video model / High noise', field: 'noise_seed', value: 4242 },
    ]);
  });

  it('names an untitled placeholder in a seed label by its instance name', () => {
    const untitled = {
      ...mkWf([mkNode({ id: 50, type: 'a-subgraph-uuid', properties: { mobileInstanceNumber: 2 } })]),
      definitions: {
        subgraphs: [{
          id: 'a-subgraph-uuid',
          name: 'Section {n}',
          nodes: [mkNode({ id: 7, type: 'KSampler', title: 'High noise' })],
          links: [],
        }],
      },
    } as Workflow;

    const seeds = collectQueueSeeds(
      { '50:7': { class_type: 'KSampler', inputs: { noise_seed: 4242 } } },
      untitled,
    );
    expect(seeds.map((seed) => seed.label)).toEqual(['Section 2 / High noise']);
  });

  it('falls back to the class type when no workflow came with the item', () => {
    // History from another client can arrive without an embedded workflow; the
    // seed is still in the prompt, so the row is still worth showing.
    const seeds = collectQueueSeeds(
      { '3': { class_type: 'KSampler', inputs: { seed: 987 } } },
    );
    expect(seeds).toEqual([
      { nodeId: '3', label: 'KSampler', field: 'seed', value: 987 },
    ]);
  });

  it('ignores a connected seed and fields that merely mention seed', () => {
    const seeds = collectQueueSeeds(
      {
        '3': {
          class_type: 'KSampler',
          // A linked seed is [sourceNodeId, slot] — not a value this run owns.
          inputs: { seed: [9, 0], seed_mode: 'randomize', seed_offset: 5 },
        },
      },
      workflow,
    );

    expect(seeds).toEqual([]);
  });
});

describe('withoutSeedFieldChanges', () => {
  const seeds = [{ nodeId: '3', label: 'Sampler', field: 'seed', value: 987 }];

  it('drops the widget change the seeds list already reports', () => {
    const changes = withoutSeedFieldChanges(
      [
        {
          nodeId: '3',
          label: 'Sampler',
          order: 3,
          changes: [
            { field: 'seed', before: '123', after: '987' },
            { field: 'steps', before: '20', after: '30' },
          ],
        },
      ],
      seeds,
    );

    expect(changes).toEqual([
      {
        nodeId: '3',
        label: 'Sampler',
        order: 3,
        changes: [{ field: 'steps', before: '20', after: '30' }],
      },
    ]);
  });

  it('drops a node whose only change was its seed', () => {
    const changes = withoutSeedFieldChanges(
      [
        {
          nodeId: '3',
          label: 'Sampler',
          order: 3,
          changes: [{ field: 'seed', before: '123', after: '987' }],
        },
      ],
      seeds,
    );

    expect(changes).toEqual([]);
  });

  it('drops a placeholder seed change reported under a hierarchical execution id', () => {
    // The executed seed reports under "30:3" (the inner node that ran), but
    // the widget its write-back changed sits on placeholder 30 — whose slot
    // has no resolvable name, so the diff labels it "widget 6".
    const changes = withoutSeedFieldChanges(
      [
        {
          nodeId: '30',
          label: 'Text to Image',
          order: 0,
          changes: [{ field: 'widget 6', before: '594361197674106', after: '976226005' }],
        },
      ],
      [{ nodeId: '30:3', label: 'Text to Image / KSampler', field: 'seed', value: 976226005 }],
    );

    expect(changes).toEqual([]);
  });

  it('keeps a non-seed edit on the seed node that collides with the seed value', () => {
    const nodeChanges = [
      {
        nodeId: '3',
        label: 'Sampler',
        order: 3,
        changes: [{ field: 'steps', before: '20', after: '987' }],
      },
    ];
    expect(withoutSeedFieldChanges(nodeChanges, seeds)).toEqual(nodeChanges);
  });

  it('keeps the same value on a different node', () => {
    const nodeChanges = [
      {
        nodeId: '4',
        label: 'Other sampler',
        order: 4,
        changes: [{ field: 'seed', before: '1', after: '987' }],
      },
    ];
    expect(withoutSeedFieldChanges(nodeChanges, seeds)).toEqual(nodeChanges);
  });
});
