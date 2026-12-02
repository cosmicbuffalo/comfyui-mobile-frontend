import type { NodeTypes, Workflow, WorkflowLink, WorkflowNode, WorkflowSubgraphLink } from '@/api/types';
import { getLinkId, getLinkOriginId } from '@/utils/canonicalWorkflowOps';
import { collectAllWorkflowNodes } from '@/utils/workflowNodes';
import { getActiveNodeInputDefinitions } from './dynamicComboRebuild';
import { getNodeWidgetIndexMap, getPrimitiveInlineValue, getWidgetValue, getWorkflowWidgetIndexMap, isRecord } from './widgetSlots';

/** What a run sends, which stock's live widgets already hold. */
export interface ReplacementContext {
  nodeTypes?: NodeTypes;
  seedOverrides?: Record<number, number>;
  /** The seeds a run resolved, keyed "nodeId" at the root and "subgraphId:nodeId" inside a definition. */
  scopedSeedOverrides?: Record<string, number>;
  /** Leave filename tokens in a save node's prefix as saved: the queue preview compares prefixes, it does not send them. */
  keepFilenameTokens?: boolean;
}

const DATE_PARTS = {
  d: (date: Date) => date.getDate(),
  M: (date: Date) => date.getMonth() + 1,
  h: (date: Date) => date.getHours(),
  m: (date: Date) => date.getMinutes(),
  s: (date: Date) => date.getSeconds(),
};

const DATE_FORMAT_PATTERN =
  Object.keys(DATE_PARTS)
    .map((key) => `${key}${key}?`)
    .join("|") + "|yyy?y?";

const ILLEGAL_FILENAME_CHARS =
  // eslint-disable-next-line no-control-regex
  /[/?<>\\:*|"\x00-\x1F\x7F]/g;

function formatDateToken(text: string, date: Date): string {
  return text.replace(new RegExp(DATE_FORMAT_PATTERN, "g"), (token: string): string => {
    if (token === "yy") return `${date.getFullYear()}`.substring(2);
    if (token === "yyyy") return date.getFullYear().toString();
    if (token[0] in DATE_PARTS) {
      const part = DATE_PARTS[token[0] as keyof typeof DATE_PARTS](date);
      return `${part}`.padStart(token.length, "0");
    }
    return token;
  });
}

function resolveReplacementWidgetValue(
  workflow: Workflow,
  node: WorkflowNode,
  widgetName: string,
  context?: ReplacementContext,
): unknown {
  // A PrimitiveNode has already written its value into the widget it feeds.
  // Link ids are per graph: look the link up where the node lives.
  const fedLink = node.inputs?.find((input) => input.widget?.name === widgetName && input.link != null)?.link;
  const scope = workflow.nodes.includes(node)
    ? workflow
    : workflow.definitions?.subgraphs?.find((subgraph) => subgraph.nodes?.includes(node));
  const scopeLinks: Array<WorkflowLink | WorkflowSubgraphLink> = scope?.links ?? [];
  const link = fedLink == null ? undefined : scopeLinks.find((candidate) => getLinkId(candidate) === fedLink);
  const feeder = link === undefined ? undefined : scope?.nodes?.find((candidate) => candidate.id === getLinkOriginId(link));
  if (feeder?.type === 'PrimitiveNode') {
    const value = getPrimitiveInlineValue(feeder);
    if (value !== undefined) return value;
  }
  if (widgetName === 'seed' || widgetName === 'noise_seed') {
    const scoped = context?.scopedSeedOverrides?.[scope === workflow ? String(node.id) : `${(scope as { id?: string } | undefined)?.id}:${node.id}`];
    if (scoped !== undefined) return scoped;
    if (context?.seedOverrides?.[node.id] !== undefined) return context.seedOverrides[node.id];
  }

  const widgetIndexMap = getWorkflowWidgetIndexMap(workflow, node.id);
  const mappedIndex = widgetIndexMap?.[widgetName];
  if (mappedIndex !== undefined) {
    return getWidgetValue(node, widgetName, mappedIndex);
  }
  if (isRecord(node.widgets_values)) return getWidgetValue(node, widgetName, undefined);

  // A stock-saved node: find the widget's slot from its schema.
  const typeDef = context?.nodeTypes?.[node.type];
  if (!typeDef) return undefined;
  const definition = getActiveNodeInputDefinitions(typeDef, node, getNodeWidgetIndexMap(workflow, node))
    .find((entry) => entry.qualifiedName === widgetName && entry.widgetIndex !== null);
  return definition?.value;
}

export function applyTextReplacements(workflow: Workflow, value: string, context?: ReplacementContext): string {
  const allNodes = collectAllWorkflowNodes(workflow);

  return value.replace(/%([^%]+)%/g, (match, text: string) => {
    const split = text.split(".");
    if (split.length !== 2) {
      if (split[0]?.startsWith("date:")) {
        return formatDateToken(split[0].substring(5), new Date());
      }

      if (text !== "width" && text !== "height") {
        console.warn("[workflowInputs] Invalid replacement pattern", text);
      }
      return match;
    }

    let nodes = allNodes.filter(
      (nodeItem) => nodeItem.properties?.["Node name for S&R"] === split[0]
    );
    if (!nodes.length) {
      nodes = allNodes.filter(
        (nodeItem) => (nodeItem as { title?: unknown }).title === split[0]
      );
    }
    if (!nodes.length) {
      console.warn("[workflowInputs] Unable to find node", split[0]);
      return match;
    }
    if (nodes.length > 1) {
      console.warn("[workflowInputs] Multiple nodes matched", split[0], "using first match");
    }

    const node = nodes[0];
    const widgetValue = resolveReplacementWidgetValue(workflow, node, split[1], context);
    if (widgetValue === undefined) {
      console.warn(
        "[workflowInputs] Unable to find widget",
        split[1],
        "on node",
        split[0],
        node
      );
      return match;
    }

    return `${widgetValue ?? ""}`.replace(ILLEGAL_FILENAME_CHARS, "_");
  });
}

// The nodes whose filename_prefix serializeValue applies the replacements:
// stock's Comfy.SaveImageExtraOutput list, then VideoHelperSuite's
// addDateFormatting, KJNodes' jsnodes.js and FeiHou's
// video_combine_v2.js. Any other node gets the raw text (and may
// resolve the tokens itself).
const SAVE_NODE_TYPES = new Set([
  "SaveImage",
  "SaveImageAdvanced",
  "SaveSVGNode",
  "SaveVideo",
  "SaveAnimatedWEBP",
  "SaveWEBM",
  "SaveAudio",
  "SaveAudioMP3",
  "SaveAudioOpus",
  "SaveAudioAdvanced",
  "SaveGLB",
  "Save3DAdvanced",
  "SaveGaussianSplat",
  "SavePointCloud",
  "SaveAnimatedPNG",
  "CLIPSave",
  "VAESave",
  "ModelSave",
  "LoraSave",
  "SaveLatent",
  "VHS_VideoCombine",
  "SaveImageKJ",
  "SaveImageWithAlpha",
  "SaveStringKJ",
  "DecodeAndSaveVideo",
  "ModelSaveKJ",
  "LoraExtractKJ",
  "VideoCombineV2",
]);

export function finalizeInputValue(
  workflow: Workflow,
  classType: string,
  inputName: string,
  value: unknown,
  context?: ReplacementContext,
): unknown {
  if (inputName === "filename_prefix" && typeof value === "string" && SAVE_NODE_TYPES.has(classType)) {
    if (context?.keepFilenameTokens) return value;
    return applyTextReplacements(workflow, value, context);
  }
  return value;
}
