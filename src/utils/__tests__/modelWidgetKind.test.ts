import { describe, expect, it } from "vitest";
import { modelKindFromOptions, modelWidgetKind } from "../modelWidgetKind";

describe("modelWidgetKind", () => {
  it("maps lora widgets to loras", () => {
    expect(modelWidgetKind("lora_name")).toBe("loras");
    expect(modelWidgetKind("lora_name_1")).toBe("loras");
    expect(modelWidgetKind("lora_2")).toBe("loras");
  });

  it("maps checkpoint and unet widgets to checkpoints", () => {
    expect(modelWidgetKind("ckpt_name")).toBe("checkpoints");
    expect(modelWidgetKind("unet_name")).toBe("checkpoints");
  });

  it("maps embedding widgets to embeddings", () => {
    expect(modelWidgetKind("embedding_name")).toBe("embeddings");
  });

  it("is case-insensitive", () => {
    expect(modelWidgetKind("CKPT_NAME")).toBe("checkpoints");
  });

  it("returns null for unmapped widgets (e.g. VAE, sampler)", () => {
    expect(modelWidgetKind("vae_name")).toBeNull();
    expect(modelWidgetKind("sampler_name")).toBeNull();
    expect(modelWidgetKind("")).toBeNull();
    expect(modelWidgetKind(null)).toBeNull();
    expect(modelWidgetKind(undefined)).toBeNull();
  });
});

describe('modelKindFromOptions', () => {
  const nodeTypes = {
    LoraLoader: { input: { required: { lora_name: [['a.safetensors', 'styles/b.safetensors']] } } },
    CheckpointLoaderSimple: { input: { required: { ckpt_name: [['base.safetensors']] } } },
    UNETLoader: { input: { required: { unet_name: [['unet.safetensors']] } } },
  } as never;

  it('recognises a lora listing behind a prompt entry', () => {
    expect(modelKindFromOptions(['Pick a LoRA to add', 'a.safetensors', 'styles/b.safetensors'], nodeTypes)).toBe('loras');
  });
  it('recognises a listing with no leading entry, and a subset of one', () => {
    expect(modelKindFromOptions(['a.safetensors'], nodeTypes)).toBe('loras');
    expect(modelKindFromOptions(['None', 'unet.safetensors'], nodeTypes)).toBe('checkpoints');
    expect(modelKindFromOptions(['base.safetensors'], nodeTypes)).toBe('checkpoints');
  });
  it('leaves other combos alone', () => {
    expect(modelKindFromOptions(['euler', 'dpmpp_2m'], nodeTypes)).toBeNull();
    expect(modelKindFromOptions(['None'], nodeTypes)).toBeNull();
    expect(modelKindFromOptions(['None', 'Other', 'a.safetensors'], nodeTypes)).toBeNull();
    expect(modelKindFromOptions(['a.safetensors', 'not-a-model'], nodeTypes)).toBeNull();
    expect(modelKindFromOptions([], nodeTypes)).toBeNull();
    expect(modelKindFromOptions(['a.safetensors'], null)).toBeNull();
  });
});
