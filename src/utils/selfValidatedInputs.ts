import type { NodeTypes } from '@/api/types';

/**
 * Inputs a node type checks in its own `VALIDATE_INPUTS`.
 *
 * ComfyUI skips its combo membership (and min/max) check for an input the
 * node's validate function names as an argument, and for every input when it
 * takes `**kwargs` — the node decides what it accepts. `object_info` does not
 * say which, so `/mobile/api/self-validated-inputs` reads the signature the way
 * ComfyUI does, and the answer is stamped onto the input's own options here.
 * Widget definitions spread an input's options into the control's, so the mark
 * reaches every card (top level, promoted, proxied) without more plumbing.
 */

/** Option key set on an input the node validates itself. */
export const SELF_VALIDATED_KEY = '__selfValidated';

/** Per type: the validate function's argument names, or true for `**kwargs`. */
export type SelfValidatedAnswer = Record<string, string[] | true>;

export function markSelfValidatedInputs(types: NodeTypes, answer: SelfValidatedAnswer): NodeTypes {
  for (const [type, validated] of Object.entries(answer)) {
    const def = types[type];
    if (!def?.input) continue;
    for (const section of [def.input.required, def.input.optional]) {
      if (!section) continue;
      for (const [name, entry] of Object.entries(section)) {
        if (!Array.isArray(entry)) continue;
        if (validated !== true && !validated.includes(name)) continue;
        section[name] = [entry[0], { ...(entry[1] ?? {}), [SELF_VALIDATED_KEY]: true }];
      }
    }
  }
  return types;
}

/** True when a widget's options carry the mark: the node accepts what it accepts. */
export function isSelfValidatedInput(options: unknown): boolean {
  return Boolean(
    options && typeof options === 'object' && !Array.isArray(options)
    && (options as Record<string, unknown>)[SELF_VALIDATED_KEY] === true,
  );
}
