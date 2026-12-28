import type { ExtensionRuntime } from '@/domHost/runtime/nodeClasses';
import type { NodeTypes } from '@/api/types';
import { upperTypeName } from '@/utils/workflowInputs/typeName';

/**
 * The widget types stock registers itself (ComfyWidgets plus its core
 * extensions' getCustomWidgets), as of 1.63.0. Stock makes a widget of a
 * registered type and a socket of anything else.
 */
const STOCK_WIDGET_TYPES = new Set([
  'INT', 'FLOAT', 'BOOLEAN', 'STRING', 'MARKDOWN', 'COMBO', 'IMAGEUPLOAD', 'COLOR', 'IMAGECOMPARE',
  'BOUNDING_BOX', 'CHART', 'GALLERIA', 'PAINTER', 'COMPOSITOR', 'TEXTAREA', 'CURVE', 'RANGE',
  'VIDEO_EDIT', 'VIDEO_CONCAT', 'RESOLUTION_PREVIEW', 'BOUNDING_BOXES', 'LIGHT_INFO_PREVIEW',
  'COLORS', 'COMFY_DYNAMICCOMBO_V3', 'COMFY_DYNAMICGROUP_V3', 'LOAD_3D', 'LOAD_3D_ADVANCED',
  'PREVIEW_3D', 'CAMERA_INFO_STATE', 'WEBCAM', 'AUDIO_UI', 'AUDIOUPLOAD', 'AUDIO_RECORD',
  'COMFY_BRANCH_INPUT_NAMES', 'COMFY_BRANCH_SELECTOR',
]);

// Data types that are sockets even before the node definitions are known.
const CORE_SOCKET_TYPES = new Set([
  'MODEL', 'CLIP', 'VAE', 'CONDITIONING', 'LATENT', 'IMAGE', 'MASK', 'AUDIO', 'VIDEO',
  'CONTROL_NET', 'CLIP_VISION', 'CLIP_VISION_OUTPUT', 'STYLE_MODEL', 'GLIGEN', 'UPSCALE_MODEL',
  'SIGMAS', 'SAMPLER', 'GUIDER', 'NOISE', 'TAESD', 'LATENT_UPSCALE_MODEL', 'AUDIO_ENCODER',
  'AUDIO_ENCODER_OUTPUT', 'MESH', 'VOXEL', 'HOOKS', 'TIMESTEPS_RANGE',
  '*', 'COMFY_MATCHTYPE_V3',
]);

// The extension host fills this registry through getCustomWidgets. Stock's
// widgetStore looks up constructors by the exact type, including case.
export const customWidgetConstructors: ReturnType<ExtensionRuntime['customWidgets']> = Object.create(null);

function isRegisteredCustomWidget(type: string | unknown[]): boolean {
  return typeof type === 'string' && typeof customWidgetConstructors[type] === 'function';
}

let outputTypes = new Set<string>();

/** Remember which types the installed nodes output. Call when definitions load. */
export function registerNodeOutputTypes(nodeTypes: NodeTypes): void {
  outputTypes = new Set();
  for (const def of Object.values(nodeTypes ?? {})) {
    for (const output of def.output ?? []) {
      // A combo output is listed as its array of options.
      if (typeof output !== 'string') continue;
      for (const type of output.split(',')) outputTypes.add(upperTypeName(type));
    }
  }
}

/**
 * Whether an input of this type, absent from a saved node and carrying no
 * widget declaration, is a data socket. For packs whose scripts have not
 * loaded, keep the legacy fallback for types no installed node outputs.
 */
export function isDataSocketType(typeOrOptions: string | unknown[]): boolean {
  const type = upperTypeName(typeOrOptions);
  if (STOCK_WIDGET_TYPES.has(type) || isRegisteredCustomWidget(typeOrOptions)) return false;
  // Stock registers no widget for a union; one that has a widget declares widgetType.
  return CORE_SOCKET_TYPES.has(type) || type.includes(',') || outputTypes.has(type);
}
