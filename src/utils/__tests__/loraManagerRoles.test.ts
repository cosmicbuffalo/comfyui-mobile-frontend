import { describe, expect, it } from 'vitest';
import {
  isLoraChainProviderNodeType,
  isLoraCyclerNodeType,
  isLoraDirectProviderNodeType,
  isLoraLoaderNodeType,
  isLoraManagerNodeType,
  isLoraTextLoaderNodeType,
} from '../loraManager';

const predicates = {
  loader: isLoraLoaderNodeType,
  text: isLoraTextLoaderNodeType,
  chain: isLoraChainProviderNodeType,
  direct: isLoraDirectProviderNodeType,
  cycler: isLoraCyclerNodeType,
  manager: isLoraManagerNodeType,
};

const cases: Array<[string, Partial<Record<keyof typeof predicates, boolean>>]> = [
  ['Lora Loader (LoraManager)', { loader: true, manager: true }],
  ['LoRA Text Loader (LoraManager)', { text: true, manager: true }],
  ['Lora Stacker (LoraManager)', { chain: true, direct: true, manager: true }],
  ['Lora Randomizer (LoraManager)', { chain: true, direct: true, manager: true }],
  ['Lora Cycler (LoraManager)', { chain: true, direct: true, cycler: true, manager: true }],
  ['WanVideo Lora Select (LoraManager)', { direct: true, manager: true }],
  ['Lora Loader (rgthree)', {}],
  ['LoraLoader', {}],
  ['Lora Stacker', {}],
  ['Some Other Node (LoraManager)', {}],
  // Substring fallbacks for type names the pack may ship later.
  ['Lora Loader Lite (LoraManager)', { loader: true, manager: true }],
  ['LoRA Text Loader V2 (loramanager)', { text: true, manager: true }],
  ['Lora Stacker V2 (LoraManager)', { chain: true, direct: true, manager: true }],
  ['Lora Cycler Pro (LoraManager)', { chain: true, direct: true, cycler: true, manager: true }],
  ['WanVideo Lora Select V2 (LoraManager)', { direct: true, manager: true }],
];

describe('Lora Manager node roles', () => {
  it.each(cases)('%s', (type, expected) => {
    for (const [role, predicate] of Object.entries(predicates)) {
      expect(predicate(type), `${type} as ${role}`).toBe(expected[role as keyof typeof predicates] ?? false);
    }
  });
});
