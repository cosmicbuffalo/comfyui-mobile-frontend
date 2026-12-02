import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { getWidgetIndexForInput } from '@/hooks/useWorkflow';
import { isServerResolvedPath, splitPathAnnotation } from '@/utils/annotatedPath';
import { getComboOptions, isComboType, REMOTE_WIDGET_PLACEHOLDER, resolveComboOption } from '@/utils/workflowInputs/comboValues';

export interface LoadImagePreview {
  filename: string;
  subfolder: string;
  type: string;
}

const PREVIEW_INPUT_NAMES = ['image', 'filename', 'file'];

export function resolveLoadImagePreview(
  workflow: Workflow,
  nodeTypes: NodeTypes | null,
  node: WorkflowNode
): LoadImagePreview | null {
  if (!nodeTypes) return null;
  for (const inputName of PREVIEW_INPUT_NAMES) {
    const widgetIndex = getWidgetIndexForInput(workflow, nodeTypes, node, inputName);
    if (widgetIndex == null) continue;
    if (!Array.isArray(node.widgets_values)) return null;
    const rawValue = node.widgets_values[widgetIndex];
    if (rawValue === REMOTE_WIDGET_PLACEHOLDER) return null;
    if (isOfferedValueMissing(nodeTypes, node, inputName, rawValue)) return null;
    return parseInputImageValue(rawValue);
  }
  return null;
}

/**
 * The card flags a plain value its combo does not offer as "Missing on ComfyUI
 * server" (ComboControl); a preview of it could only fail. A path the server
 * resolves itself (see isServerResolvedPath) is not held to the list, and a
 * remote combo's options are not in object_info.
 */
function isOfferedValueMissing(nodeTypes: NodeTypes, node: WorkflowNode, inputName: string, value: unknown): boolean {
  if (typeof value !== 'string' || !value.trim()) return false;
  const typeDef = nodeTypes[node.type];
  const inputDef = typeDef?.input?.required?.[inputName] ?? typeDef?.input?.optional?.[inputName];
  if (!inputDef || !isComboType(inputDef[0])) return false;
  const inputOptions = inputDef[1] as Record<string, unknown> | undefined;
  if (isServerResolvedPath(value.trim(), inputOptions)) return false;
  if (inputOptions?.remote) return false;
  return resolveComboOption(value, getComboOptions(inputDef[0], inputOptions)) === undefined;
}

function parseInputImageValue(value: unknown): LoadImagePreview | null {
  if (typeof value === 'string' && value.trim()) {
    // Strip ComfyUI's directory annotation before splitting. Leaving " [input]"
    // glued to the filename still *displays* fine -- /view calls
    // annotated_filepath itself -- but it makes this ref a different string
    // from the one a mask save records, so cross-session undo cannot match the
    // two. It also names the directory, so prefer it over assuming input.
    const annotated = splitPathAnnotation(value.trim());
    const { filename, subfolder } = splitSubfolder(annotated.path);
    return { filename, subfolder, type: annotated.type ?? 'input' };
  }
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const filename = typeof record.filename === 'string'
    ? record.filename
    : typeof record.name === 'string'
      ? record.name
      : null;
  if (!filename || !filename.trim()) return null;
  const subfolder = typeof record.subfolder === 'string' ? record.subfolder : '';
  const annotated = splitPathAnnotation(filename.trim());
  const type = typeof record.type === 'string' ? record.type : (annotated.type ?? 'input');
  const { filename: parsedName, subfolder: parsedSubfolder } = splitSubfolder(annotated.path);
  return {
    filename: parsedName,
    subfolder: subfolder || parsedSubfolder,
    type
  };
}

function splitSubfolder(path: string): { filename: string; subfolder: string } {
  const normalized = path.replace(/^\/+/, '');
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length <= 1) {
    return { filename: normalized, subfolder: '' };
  }
  const filename = parts.pop() ?? normalized;
  return { filename, subfolder: parts.join('/') };
}
