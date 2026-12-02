import type { LoraManagerPrefix } from "@/api/loraManagerClient";
import type { NodeTypes } from "@/api/types";
import { getComboOptions, isComboType } from "@/utils/workflowInputs/comboValues";

// Map a ComfyUI combo-widget name to the Lora Manager model type whose metadata
// describes its options, or null when LM has no matching catalog (the widget then
// keeps its plain-text rendering).
//
// VAE is intentionally null: LM has no dedicated VAE prefix, so VAE combos fall back.
export function modelWidgetKind(
  widgetName: string | null | undefined,
): LoraManagerPrefix | null {
  if (!widgetName || typeof widgetName !== "string") return null;
  const name = widgetName.toLowerCase();

  // Loras: `lora_name`, `lora_name_1`, `lora_0`, etc.
  if (name === "lora_name" || name.startsWith("lora_name") || /^lora(_|$)/.test(name)) {
    return "loras";
  }

  // Checkpoints, including unet/diffusion models which LM catalogs under `checkpoints`.
  if (name === "ckpt_name" || name === "unet_name") return "checkpoints";

  // Embeddings (rare as a combo widget, but mapped for completeness).
  if (name === "embedding_name" || name.startsWith("embedding")) return "embeddings";

  return null;
}

// The loaders whose combo is a model folder's listing, by catalog.
const FOLDER_LISTINGS: Array<[LoraManagerPrefix, string, string]> = [
  ["loras", "LoraLoader", "lora_name"],
  ["checkpoints", "CheckpointLoaderSimple", "ckpt_name"],
  ["checkpoints", "UNETLoader", "unet_name"],
];
const listings = new WeakMap<NodeTypes, Array<[LoraManagerPrefix, Set<unknown>]>>();

function folderListings(nodeTypes: NodeTypes) {
  let known = listings.get(nodeTypes);
  if (!known) {
    known = FOLDER_LISTINGS.map(([kind, type, input]) => {
      const def = nodeTypes[type]?.input?.required?.[input];
      return [kind, new Set(def && isComboType(def[0]) ? getComboOptions(def[0], def[1]) : [])];
    });
    listings.set(nodeTypes, known);
  }
  return known;
}

/**
 * The catalog a combo's options come from, for an input whose name says
 * nothing: every option is a file of one model folder, after at most one
 * leading entry that is not (a "None", or a prompt to pick one).
 */
export function modelKindFromOptions(
  options: readonly unknown[] | null | undefined,
  nodeTypes: NodeTypes | null | undefined,
): LoraManagerPrefix | null {
  if (!nodeTypes || !options || options.length === 0) return null;
  for (const [kind, files] of folderListings(nodeTypes)) {
    if (files.size === 0) continue;
    const from = files.has(options[0]) ? 0 : 1;
    if (options.length > from && options.slice(from).every((option) => files.has(option))) return kind;
  }
  return null;
}
