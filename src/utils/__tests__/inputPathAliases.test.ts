import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NodeTypes, Workflow } from "@/api/types";
import {
  createFilePrefixAliases,
  createInputAliases,
  InputFileNotFoundError,
  NotAnInputFileError,
  resolveFilePrefixAliases,
  resolveInputAliases,
} from "@/api/client";
import {
  annotateWorkflowInputPaths,
  hasRecognizedFilePrefixAliasShape,
  hasRecognizedInputAliasShape,
  hasRecognizedPathAliasShape,
  obfuscateQueuedInputPaths,
  obfuscateWorkflowInputPaths,
  restoreWorkflowFilePrefixes,
  restoreWorkflowInputPaths,
  restoreWorkflowPathAliases,
} from "@/utils/inputPathAliases";

vi.mock("@/api/client", async importOriginal => ({
  ...(await importOriginal<typeof import("@/api/client")>()),
  createInputAliases: vi.fn(),
  createFilePrefixAliases: vi.fn(),
  resolveInputAliases: vi.fn(),
  resolveFilePrefixAliases: vi.fn(),
}));

const nodeTypes: NodeTypes = {
  LoadImage: {
    input: { required: { image: [["private/photo.png"]] } },
    input_order: { required: ["image"] },
    output: ["IMAGE", "MASK"],
    name: "LoadImage",
    display_name: "Load Image",
    description: "",
    python_module: "nodes",
    category: "image",
  },
  SaveImage: {
    input: { required: { images: ["IMAGE"], filename_prefix: ["STRING", {}] } },
    input_order: { required: ["images", "filename_prefix"] },
    output: [],
    name: "SaveImage",
    display_name: "Save Image",
    description: "",
    python_module: "nodes",
    category: "image",
  },
};

const workflow: Workflow = {
  last_node_id: 2,
  last_link_id: 0,
  nodes: [{
    id: 1,
    type: "LoadImage",
    pos: [0, 0],
    size: [100, 100],
    flags: {},
    order: 0,
    mode: 0,
    inputs: [],
    outputs: [],
    properties: {},
    widgets_values: ["private/photo.png", "image"],
  }, {
    id: 2,
    type: "SaveImage",
    pos: [0, 0],
    size: [100, 100],
    flags: {},
    order: 1,
    mode: 0,
    inputs: [{ name: "images", type: "IMAGE", link: null }],
    outputs: [],
    properties: {},
    widgets_values: ["private/client/portrait"],
  }],
  links: [],
  groups: [],
  config: {},
  version: 0.4,
};

const aliasesFor = (table: Record<string, string>) => async (paths: string[]) =>
  Object.fromEntries(Object.entries(table).filter(([path]) => paths.includes(path)));

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(createInputAliases).mockImplementation(async paths => {
    // A promoted loader's leftover value often names a file that is gone.
    if (paths.some(path => path.includes("stale"))) throw new InputFileNotFoundError("Input file not found");
    return aliasesFor({
      "private/photo.png": ".mi-deadbeef.png",
      "private/fallthrough.png": ".mi-abcd.png",
    })(paths);
  });
  vi.mocked(createFilePrefixAliases).mockImplementation(aliasesFor({ "private/client/portrait": "mp-deadbeef" }));
  vi.mocked(resolveInputAliases).mockImplementation(aliasesFor({ ".mi-deadbeef.png": "private/photo.png" }));
  vi.mocked(resolveFilePrefixAliases).mockImplementation(aliasesFor({ "mp-deadbeef": "private/client/portrait" }));
});

/**
 * A mask-editor save writes ComfyUI's annotated-filepath form into the widget:
 * `clipspace/<file>.png [input]`. The bracketed part names the base directory
 * and is not on disk, so handing the whole string to the alias endpoint asks
 * for a file that cannot exist -- it raises "Input file not found" and takes
 * the entire queue submission down.
 */
describe("annotated filepaths (mask editor output)", () => {
  const MASKED = "clipspace/clipspace-painted-masked-1787873188151.png";
  const ANNOTATED = `${MASKED} [input]`;

  function maskedWorkflow(value: string): Workflow {
    return {
      ...workflow,
      nodes: [{ ...workflow.nodes[0], widgets_values: [value, "image"] }],
    };
  }

  function maskedPrompt(value: string) {
    return { "1": { class_type: "LoadImage", inputs: { image: value } } };
  }

  beforeEach(() => {
    vi.mocked(createInputAliases).mockImplementation(aliasesFor({
      [MASKED]: ".mi-cafe.png", "private/photo.png": ".mi-deadbeef.png",
    }));
    vi.mocked(resolveInputAliases).mockImplementation(aliasesFor({ ".mi-cafe.png": MASKED }));
  });

  it("asks the server to alias the path WITHOUT the annotation", async () => {
    await obfuscateQueuedInputPaths(maskedPrompt(ANNOTATED), maskedWorkflow(ANNOTATED), nodeTypes);
    // The bug: passing ANNOTATED here made the backend raise.
    expect(vi.mocked(createInputAliases).mock.calls[0][0]).toEqual([MASKED]);
  });

  it("re-attaches the annotation to the aliased value", async () => {
    const result = await obfuscateQueuedInputPaths(
      maskedPrompt(ANNOTATED), maskedWorkflow(ANNOTATED), nodeTypes,
    );
    // Keeping the suffix means the value has the same shape whether or not
    // obfuscation is enabled, and still resolves against input/.
    expect((result.prompt["1"] as { inputs: { image: string } }).inputs.image)
      .toBe(".mi-cafe.png [input]");
    expect(result.workflow.nodes[0].widgets_values).toEqual([".mi-cafe.png [input]", "image"]);
  });

  it("round-trips back to the annotated path on restore", async () => {
    const obfuscated = await obfuscateQueuedInputPaths(
      maskedPrompt(ANNOTATED), maskedWorkflow(ANNOTATED), nodeTypes,
    );
    const restored = await restoreWorkflowInputPaths(obfuscated.workflow, nodeTypes);
    expect(restored.nodes[0].widgets_values).toEqual([ANNOTATED, "image"]);
  });

  it("recognises an annotated alias as aliased", () => {
    const wf = maskedWorkflow(".mi-cafe.png [input]");
    expect(hasRecognizedInputAliasShape(wf, nodeTypes)).toBe(true);
  });

  it("leaves an [output]-annotated value alone", async () => {
    // Output-resident files are not managed by this mechanism; aliasing them
    // against input/ is what the LoadImageOutput guard already avoids.
    const value = "run_00012_.png [output]";
    const result = await obfuscateQueuedInputPaths(
      maskedPrompt(value), maskedWorkflow(value), nodeTypes,
    );
    expect(vi.mocked(createInputAliases)).not.toHaveBeenCalled();
    expect((result.prompt["1"] as { inputs: { image: string } }).inputs.image).toBe(value);
  });

  it("still aliases a plain unannotated path", async () => {
    const result = await obfuscateQueuedInputPaths(
      maskedPrompt("private/photo.png"), workflow, nodeTypes,
    );
    expect((result.prompt["1"] as { inputs: { image: string } }).inputs.image)
      .toBe(".mi-deadbeef.png");
  });
});

describe("inactive image files", () => {
  const image = (id: number, file: string, mode = 4) => ({
    ...workflow.nodes[0], id, mode, widgets_values: [`private/${file}.png [input]`, "image"],
  });
  const missing = image(1, "missing");
  const existing = image(2, "photo");
  const active = image(3, "active", 0);

  beforeEach(async () => {
    const client = await vi.importActual<typeof import("@/api/client")>("@/api/client");
    vi.mocked(createInputAliases).mockImplementation(client.createInputAliases);
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      const { paths } = JSON.parse(String(init.body)) as { paths: string[] };
      if (paths.includes("private/missing.png")) {
        return Response.json({ error: "Input file not found" }, { status: 404 });
      }
      const aliases = await aliasesFor({
        "private/photo.png": ".mi-abcd.png",
        "private/active.png": ".mi-aaaa.png",
      })(paths);
      return Response.json({ aliases });
    }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it("isolates a missing inactive file from other inactive and active paths", async () => {
    const file = { ...workflow, nodes: [missing, existing, active] };
    const prompt = { "3": { class_type: "LoadImage", inputs: { image: active.widgets_values[0] } } };
    const queued = await obfuscateQueuedInputPaths(prompt, file, nodeTypes);
    const saved = await obfuscateWorkflowInputPaths(file, nodeTypes);
    expect(JSON.stringify([queued, saved])).not.toContain("private/");
    for (const copy of [queued.workflow, saved]) {
      expect(copy.nodes.map(node => node.widgets_values)).toEqual([
        ["", "image"], [".mi-abcd.png [input]", "image"], [".mi-aaaa.png [input]", "image"],
      ]);
    }
    expect(queued.prompt["3"]).toMatchObject({ inputs: { image: ".mi-aaaa.png [input]" } });
    expect(createInputAliases).toHaveBeenCalledWith(["private/active.png"]);
    expect(createInputAliases).toHaveBeenCalledWith(["private/missing.png"]);
  });

  it.each([2, 4])("treats an unpromoted image inside an inactive host (mode %i) as inactive", async mode => {
    const file = {
      ...workflow, nodes: [{ ...workflow.nodes[0], type: "group", mode, widgets_values: [] }],
      definitions: { subgraphs: [{ id: "group", nodes: [{ ...missing, mode: 0 }], links: [] }] },
    };
    const saved = await obfuscateWorkflowInputPaths(file, nodeTypes);
    expect(JSON.stringify(saved)).not.toContain("private/");
    expect(saved.definitions!.subgraphs![0].nodes[0].widgets_values).toEqual(["", "image"]);
  });

  it("accepts the server's path-specific missing-file error without access controls", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: "Input file not found: private/missing.png" }, { status: 400 }));
    const saved = await obfuscateWorkflowInputPaths({ ...workflow, nodes: [missing] }, nodeTypes);
    expect(createInputAliases).toHaveBeenCalledWith(["private/missing.png"]);
    expect(JSON.stringify(saved)).not.toContain("private/");
  });

  it.each([
    [403, "Permission denied"], [404, "Unknown route"], [500, "Input file not found"], [400, "Invalid input path"],
  ] as const)("surfaces other server errors (%i)", async (status, error) => {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error }, { status }));
    await expect(obfuscateWorkflowInputPaths({ ...workflow, nodes: [existing] }, nodeTypes)).rejects.toThrow(error);
    expect(existing.widgets_values[0]).toBe("private/photo.png [input]");
  });

  it("surfaces network errors and incomplete alias responses", async () => {
    const file = { ...workflow, nodes: [existing] };
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError("offline"));
    await expect(obfuscateWorkflowInputPaths(file, nodeTypes)).rejects.toThrow("offline");
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ aliases: {} }));
    await expect(obfuscateWorkflowInputPaths(file, nodeTypes)).rejects.toThrow();
  });

  it("keeps an active missing file fatal even if an inactive node also uses it", async () => {
    const file = { ...workflow, nodes: [missing, image(2, "missing", 0), active] };
    await expect(obfuscateWorkflowInputPaths(file, nodeTypes)).rejects.toThrow("Input file not found");
    expect(createInputAliases).toHaveBeenCalledExactlyOnceWith(["private/missing.png", "private/active.png"]);
  });
});

describe("an image loader fed by another node", () => {
  const types = {
    ...nodeTypes,
    Value: { ...nodeTypes.LoadImage, name: "Value", input: { required: { value: ["STRING", {}] } }, input_order: { required: ["value"] }, output: ["COMBO"] },
    ShowText: { ...nodeTypes.LoadImage, name: "ShowText", input: { required: { text: ["STRING", {}] } }, input_order: { required: ["text"] } },
  } as unknown as NodeTypes;
  const at = (id: number, type: string, values: unknown[], rest = {}) => ({
    ...workflow.nodes[0], id, type, mode: 0, widgets_values: values, inputs: [], outputs: [], ...rest,
  });
  const value = (file: string, links: number[]) => at(1, "Value", [file], { outputs: [{ name: "COMBO", type: "COMBO", links }] });
  const loader = (link: number, mode = 0) => at(4, "LoadImage", ["private/own.png", "image"], {
    mode, inputs: [{ name: "image", type: "COMBO", widget: { name: "image" }, link }],
  });
  const reroute = (mode: number) => at(2, "Reroute", [], {
    mode, inputs: [{ name: "", type: "COMBO", link: 1 }], outputs: [{ name: "", type: "COMBO", links: [2] }],
  });
  const file = (nodes: unknown[], links: unknown[]) => ({ ...workflow, nodes, links } as Workflow);
  const direct: unknown[] = [[1, 1, 0, 4, 0, "COMBO"]];
  const valuesOf = (saved: Workflow) => Object.fromEntries(saved.nodes.map(node => [node.id, (node.widgets_values as unknown[])[0]]));

  beforeEach(async () => {
    const { InputFileNotFoundError } = await vi.importActual<typeof import("@/api/client")>("@/api/client");
    const known: Record<string, string> = { "private/own.png": ".mi-aa.png", "private/fed.png": ".mi-bb.png" };
    vi.mocked(createInputAliases).mockImplementation(async paths => {
      if (paths.some(path => !known[path])) throw new InputFileNotFoundError("Input file not found");
      return Object.fromEntries(paths.map(path => [path, known[path]]));
    });
  });

  it("keeps the loader's own image for when it is disconnected", async () => {
    const saved = await obfuscateWorkflowInputPaths(file([value("private/fed.png", [1]), loader(1)], direct), types);
    expect(valuesOf(saved)).toEqual({ 1: ".mi-bb.png", 4: ".mi-aa.png" });
  });

  it("does not need the loader's own image to exist while it is unused", async () => {
    const unused = { ...loader(1), widgets_values: ["private/gone.png", "image"] };
    const saved = await obfuscateWorkflowInputPaths(file([value("private/fed.png", [1]), unused], direct), types);
    expect(valuesOf(saved)).toEqual({ 1: ".mi-bb.png", 4: "" });
  });

  it.each([0, 2, 4])("keeps the loader's own image behind a reroute (mode %i)", async mode => {
    const through = file([value("private/fed.png", [1]), reroute(mode), loader(2)], [[1, 1, 0, 2, 0, "COMBO"], [2, 2, 0, 4, 0, "COMBO"]]);
    expect(valuesOf(await obfuscateWorkflowInputPaths(through, types))).toMatchObject({ 1: ".mi-bb.png", 4: ".mi-aa.png" });
  });

  it("treats the loader's image as in use behind a muted reroute", async () => {
    const through = file(
      [value("private/fed.png", [1]), reroute(2), { ...loader(2), widgets_values: ["private/gone.png", "image"] }],
      [[1, 1, 0, 2, 0, "COMBO"], [2, 2, 0, 4, 0, "COMBO"]],
    );
    await expect(obfuscateWorkflowInputPaths(through, types)).rejects.toThrow("Input file not found");
  });

  it("saves when only a bypassed loader reads a file that is gone", async () => {
    const saved = await obfuscateWorkflowInputPaths(file([value("private/gone.png", [1]), loader(1, 4)], direct), types);
    expect(valuesOf(saved)).toEqual({ 1: "", 4: ".mi-aa.png" });
  });

  it("queues when only a bypassed loader reads a file that is gone", async () => {
    const graph = file([value("private/gone.png", [1]), loader(1, 4)], direct);
    const queued = await obfuscateQueuedInputPaths({ "1": { class_type: "Value", inputs: { value: "private/gone.png" } } }, graph, types);
    expect(JSON.stringify(queued)).not.toContain("private/");
  });

  it("never clears a value another running node reads", async () => {
    const shared = file(
      [value("private/gone.png", [1, 2]), loader(1, 4), at(5, "ShowText", [""], { inputs: [{ name: "text", type: "STRING", widget: { name: "text" }, link: 2 }] })],
      [...direct, [2, 1, 0, 5, 0, "STRING"]],
    );
    const saved = await obfuscateWorkflowInputPaths(shared, types);
    expect(valuesOf(saved)).toMatchObject({ 1: "private/gone.png", 4: ".mi-aa.png" });
  });

  it.each([2, 4])("saves when a wired copy of a nested subgraph has mode %s and the inner leftover is gone", async mode => {
    const input = (link: number | null) => [{ name: "image", type: "COMBO", link, widget: { name: "image" } }];
    const nested = (id: string, node: object) => ({
      id, name: id, inputs: [{ id: "i", name: "image", type: "COMBO", linkIds: [5] }], outputs: [], nodes: [node],
      links: [{ id: 5, origin_id: -10, origin_slot: 0, target_id: 7, target_slot: 0, type: "COMBO" }],
    });
    const graph = file([
      value("private/fed.png", [1]),
      at(2, "Outer", ["private/fed.png"], { mode, inputs: input(1) }),
      at(3, "Outer", ["private/own.png"], { inputs: input(null) }),
    ], [[1, 1, 0, 2, 0, "STRING"]]);
    graph.definitions = { subgraphs: [
      nested("Outer", at(7, "Inner", ["private/own.png"], { inputs: input(5) })),
      nested("Inner", at(7, "LoadImage", ["private/gone.png", "image"], { inputs: input(5) })),
    ] } as unknown as Workflow["definitions"];
    const saved = await obfuscateWorkflowInputPaths(graph, types);
    expect(valuesOf(saved)).toMatchObject({ 1: ".mi-bb.png", 3: ".mi-aa.png" });
  });

  describe("by a node that is not a plain file name", () => {
    const more = {
      ...types,
      LatestFile: { ...nodeTypes.LoadImage, name: "LatestFile", input: { required: { folder: ["STRING", {}] } }, input_order: { required: ["folder"] }, output: ["STRING"], output_name: ["path"] },
    } as unknown as NodeTypes;
    const latest = (folder: string) => file([at(1, "LatestFile", [folder], { outputs: [{ name: "path", type: "STRING", links: [1] }] }), loader(1)], direct);
    const prompt = (folder: string) => ({
      "1": { class_type: "LatestFile", inputs: { folder } }, "4": { class_type: "LoadImage", inputs: { image: ["1", 0] } },
    });

    it.each([
      ["names no file", new InputFileNotFoundError("Input file not found")],
      ["is no input path", new NotAnInputFileError("Input path escapes the input directory")],
    ])("queues and saves when its one setting %s", async (_label, error) => {
      vi.mocked(createInputAliases).mockImplementation(async paths => {
        if (paths.includes("/renders")) throw error;
        return { "private/own.png": ".mi-aa.png" };
      });
      expect((await obfuscateQueuedInputPaths(prompt("/renders"), latest("/renders"), more)).prompt).toEqual(prompt("/renders"));
      expect(valuesOf(await obfuscateWorkflowInputPaths(latest("/renders"), more))).toEqual({ 1: "/renders", 4: ".mi-aa.png" });
    });

    it("still fails when the server does", async () => {
      vi.mocked(createInputAliases).mockRejectedValue(new Error("offline"));
      await expect(obfuscateWorkflowInputPaths(latest("renders"), more)).rejects.toThrow("offline");
    });
  });

  it("leaves a value that also names the output as written in the run, and restores it in the file", async () => {
    vi.mocked(createFilePrefixAliases).mockImplementation(async names => Object.fromEntries(names.map(name => [name, "mp-cc"])));
    vi.mocked(resolveInputAliases).mockImplementation(aliasesFor({ ".mi-aa.png": "private/own.png", ".mi-bb.png": "private/fed.png" }));
    vi.mocked(resolveFilePrefixAliases).mockImplementation(async names => Object.fromEntries(names.map(name => [name, "wrong"])));
    const save = at(5, "SaveImage", ["out"], { inputs: [{ name: "filename_prefix", type: "STRING", widget: { name: "filename_prefix" }, link: 2 }] });
    const graph = file([value("private/fed.png", [1, 2]), loader(1), save], [...direct, [2, 1, 0, 5, 0, "STRING"]]);
    const prompt = {
      "1": { class_type: "Value", inputs: { value: "private/fed.png" } },
      "4": { class_type: "LoadImage", inputs: { image: ["1", 0] } },
      "5": { class_type: "SaveImage", inputs: { filename_prefix: ["1", 0] } },
    };
    const queued = await obfuscateQueuedInputPaths(prompt, graph, types);
    expect(queued.prompt).toEqual(prompt);
    expect(valuesOf(queued.workflow)).toMatchObject({ 1: ".mi-bb.png" });
    const saved = await obfuscateWorkflowInputPaths(graph, types);
    expect(valuesOf(await restoreWorkflowPathAliases(saved, types))).toMatchObject({ 1: "private/fed.png" });
  });
});

describe("video and audio uploads", () => {
  const upload = (name: string, input: string, options: object) => ({
    ...nodeTypes.LoadImage, name, input: { required: { [input]: [["a"], options] } }, input_order: { required: [input] },
  });
  const types = {
    LoadVideo: upload("LoadVideo", "file", { video_upload: true }),
    LoadAudio: upload("LoadAudio", "audio", { audio_upload: true }),
    PackVideo: upload("PackVideo", "video", { video_upload: true }),
    SavedVideo: upload("SavedVideo", "file", { video_upload: true, image_folder: "output" }),
    Checkpoint: upload("Checkpoint", "file", {}),
  } as unknown as NodeTypes;
  const at = (id: number, type: string, widgets_values: unknown) => ({ ...workflow.nodes[0], id, type, widgets_values });
  const real = { "private/clip.mp4": ".mi-aa.mp4", "private/song.mp3": ".mi-bb.mp3" };

  it("hides their files in the saved and queued copies, and restores them", async () => {
    vi.mocked(createInputAliases).mockImplementation(aliasesFor(real));
    vi.mocked(resolveInputAliases).mockResolvedValue(Object.fromEntries(Object.entries(real).map(([path, alias]) => [alias, path])));
    const file = {
      ...workflow,
      nodes: [
        at(1, "LoadVideo", ["private/clip.mp4 [input]"]),
        at(2, "LoadAudio", ["private/song.mp3"]),
        at(3, "PackVideo", { video: "private/clip.mp4", videopreview: { paused: false, params: { filename: "private/clip.mp4", type: "input" } } }),
      ],
    } as Workflow;
    const prompt = {
      "1": { class_type: "LoadVideo", inputs: { file: "private/clip.mp4 [input]" } },
      "2": { class_type: "LoadAudio", inputs: { audio: "private/song.mp3" } },
      "3": { class_type: "PackVideo", inputs: { video: "private/clip.mp4" } },
    };
    const queued = await obfuscateQueuedInputPaths(prompt, file, types);
    expect(JSON.stringify(queued)).not.toContain("private/");
    expect(queued.prompt["1"]).toMatchObject({ inputs: { file: ".mi-aa.mp4 [input]" } });
    expect(queued.workflow.nodes[2].widgets_values).toMatchObject({ video: ".mi-aa.mp4", videopreview: { params: { filename: ".mi-aa.mp4" } } });
    expect(await restoreWorkflowInputPaths(queued.workflow, types)).toEqual(file);
  });

  it.each([
    ["an earlier file", { filename: "private/old.mp4", type: "input" }],
    ["a split folder", { filename: "clip.mp4", subfolder: "private", type: "input" }],
  ])("replaces %s in the player's settings", async (_label, params) => {
    vi.mocked(createInputAliases).mockImplementation(aliasesFor(real));
    const file = { ...workflow, nodes: [at(1, "PackVideo", { video: "private/clip.mp4", videopreview: { paused: true, params } })] } as Workflow;
    const { workflow: hidden } = await obfuscateQueuedInputPaths({}, file, types);
    expect(hidden.nodes[0].widgets_values).toEqual({
      video: ".mi-aa.mp4", videopreview: { paused: true, params: { filename: ".mi-aa.mp4", type: "input" } },
    });
  });

  it("leaves output files and other file choices alone", async () => {
    const file = { ...workflow, nodes: [at(1, "SavedVideo", ["private/clip.mp4"]), at(2, "Checkpoint", ["models/base.safetensors"])] } as Workflow;
    vi.mocked(createInputAliases).mockClear();
    expect((await obfuscateQueuedInputPaths({}, file, types)).workflow).toEqual(file);
    expect(createInputAliases).not.toHaveBeenCalled();
  });
});

describe("input path aliases", () => {
  it("obfuscates workflow Load Image widget paths without mutating the source", async () => {
    const result = await obfuscateWorkflowInputPaths(workflow, nodeTypes);
    expect((result.nodes[0].widgets_values as unknown[])[0]).toBe(".mi-deadbeef.png");
    expect((workflow.nodes[0].widgets_values as unknown[])[0]).toBe("private/photo.png");
    expect((result.nodes[1].widgets_values as unknown[])[0]).toBe("mp-deadbeef");
    expect((workflow.nodes[1].widgets_values as unknown[])[0]).toBe("private/client/portrait");
  });

  it("obfuscates both executable prompt and embedded workflow paths", async () => {
    const prompt = {
      "1": { class_type: "LoadImage", inputs: { image: "private/photo.png" } },
      "2": { class_type: "SaveImage", inputs: { filename_prefix: "private/client/portrait" } },
    };
    const result = await obfuscateQueuedInputPaths(prompt, workflow, nodeTypes);
    expect((result.prompt["1"] as { inputs: { image: string } }).inputs.image)
      .toBe(".mi-deadbeef.png");
    expect((result.workflow.nodes[0].widgets_values as unknown[])[0]).toBe(".mi-deadbeef.png");
    expect((result.workflow.nodes[1].widgets_values as unknown[])[0]).toBe("mp-deadbeef");
    expect(prompt).toEqual({
      "1": { class_type: "LoadImage", inputs: { image: "private/photo.png" } },
      "2": { class_type: "SaveImage", inputs: { filename_prefix: "private/client/portrait" } },
    });
    expect((result.prompt["2"] as { inputs: { filename_prefix: string } }).inputs.filename_prefix)
      .toBe("private/client/portrait");
  });

  it("skips LoadImageOutput nodes whose files live in the output folder", async () => {
    // LoadImageOutput reads from output/, so its value must never be aliased
    // against input/ (which would raise "Input file not found" and block queue).
    const outputWorkflow: Workflow = {
      ...workflow,
      nodes: [
        { ...workflow.nodes[0], type: "LoadImageOutput", widgets_values: ["render.png [output]", "image"] },
        workflow.nodes[1],
      ],
    };
    const prompt = {
      "1": { class_type: "LoadImageOutput", inputs: { image: "render.png [output]" } },
      "2": { class_type: "SaveImage", inputs: { filename_prefix: "private/client/portrait" } },
    };
    const result = await obfuscateQueuedInputPaths(prompt, outputWorkflow, nodeTypes);

    expect(createInputAliases).not.toHaveBeenCalledWith(
      expect.arrayContaining(["render.png [output]"]),
    );
    expect((result.prompt["1"] as { inputs: { image: string } }).inputs.image)
      .toBe("render.png [output]");
    expect((result.workflow.nodes[0].widgets_values as unknown[])[0]).toBe("render.png [output]");
  });

  it("leaves loaded alias values directly usable", async () => {
    const loadedAliasWorkflow: Workflow = {
      ...workflow,
      nodes: [{
        ...workflow.nodes[0],
        widgets_values: [".mi-deadbeef.png", "image"],
      }],
    };
    const result = await obfuscateWorkflowInputPaths(loadedAliasWorkflow, nodeTypes);
    expect(result).toBe(loadedAliasWorkflow);
    expect(createInputAliases).not.toHaveBeenCalled();
  });

  it("restores recognized input aliases without mutating the loaded workflow", async () => {
    const aliased: Workflow = {
      ...workflow,
      nodes: workflow.nodes.map((node) => node.id === 1
        ? { ...node, widgets_values: [".mi-deadbeef.png", "image"] }
        : node),
    };

    expect(hasRecognizedInputAliasShape(aliased, nodeTypes)).toBe(true);
    const restored = await restoreWorkflowInputPaths(aliased, nodeTypes);

    expect((restored.nodes[0].widgets_values as unknown[])[0]).toBe("private/photo.png");
    expect((aliased.nodes[0].widgets_values as unknown[])[0]).toBe(".mi-deadbeef.png");
  });

  it("restores record-shaped input widgets inside subgraphs", async () => {
    const aliasedNode = {
      ...workflow.nodes[0],
      widgets_values: { image: ".mi-deadbeef.png", upload: "image" },
    };
    const nested: Workflow = {
      ...workflow,
      nodes: [workflow.nodes[1]],
      definitions: {
        subgraphs: [{ id: "image-loader", nodes: [aliasedNode], links: [] }],
      },
    };

    const restored = await restoreWorkflowInputPaths(nested, nodeTypes);
    const values = restored.definitions?.subgraphs?.[0].nodes[0].widgets_values as Record<string, unknown>;

    expect(values.image).toBe("private/photo.png");
  });

  it("keeps unknown or stale input aliases usable", async () => {
    vi.mocked(resolveInputAliases).mockResolvedValueOnce({});
    const aliased: Workflow = {
      ...workflow,
      nodes: [{ ...workflow.nodes[0], widgets_values: [".mi-deadbeef.png", "image"] }],
    };

    const restored = await restoreWorkflowInputPaths(aliased, nodeTypes);

    expect(restored).toBe(aliased);
    expect((restored.nodes[0].widgets_values as unknown[])[0]).toBe(".mi-deadbeef.png");
  });

  it("restores recognized filename prefix aliases for locally loaded workflows", async () => {
    const aliased: Workflow = {
      ...workflow,
      nodes: workflow.nodes.map((node) => node.id === 2
        ? { ...node, widgets_values: ["mp-deadbeef"] }
        : node),
    };
    expect(hasRecognizedFilePrefixAliasShape(aliased, nodeTypes)).toBe(true);
    const restored = await restoreWorkflowFilePrefixes(aliased, nodeTypes);
    expect((restored.nodes[1].widgets_values as unknown[])[0]).toBe("private/client/portrait");
  });

  it("restores input and filename-prefix aliases in one load preflight", async () => {
    const aliased: Workflow = {
      ...workflow,
      nodes: workflow.nodes.map((node) => node.id === 1
        ? { ...node, widgets_values: [".mi-deadbeef.png", "image"] }
        : { ...node, widgets_values: ["mp-deadbeef"] }),
    };

    expect(hasRecognizedPathAliasShape(aliased, nodeTypes)).toBe(true);
    const restored = await restoreWorkflowPathAliases(aliased, nodeTypes);

    expect((restored.nodes[0].widgets_values as unknown[])[0]).toBe("private/photo.png");
    expect((restored.nodes[1].widgets_values as unknown[])[0]).toBe("private/client/portrait");
  });
});

/**
 * Promoting a LoadImage's `image` widget to the subgraph boundary moves the
 * live value onto the PLACEHOLDER; the inner node keeps a copy that stops being
 * updated. Every walk here recurses into the definition's nodes but gated on
 * `isLoadImageType(node.type)`, and a placeholder's type is the definition id --
 * so the stale inner copy was aliased and the real value was skipped. With
 * obfuscation on, an alias left on a placeholder was never resolved back, and
 * mobile_object_info strips alias entries from the offered options: the card
 * showed an unofferable `.mi-<hash>` while the run worked off the hard link.
 */
describe("a LoadImage widget promoted to a subgraph boundary", () => {
  const SUBGRAPH_ID = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff";

  /**
   * @param boundaryLabel a display label on the boundary slot, as a rename or a
   *   `{n}` template produces. The canonical widget name stays `image`.
   * @param liveValue what the placeholder holds for the promoted widget.
   */
  function makePromotedWorkflow(liveValue: string, boundaryLabel?: string): Workflow {
    return {
      last_node_id: 7,
      last_link_id: 1,
      nodes: [{
        id: 7,
        type: SUBGRAPH_ID,
        pos: [0, 0], size: [100, 100], flags: {}, order: 0, mode: 0,
        inputs: [{
          name: "image",
          type: "COMBO",
          link: null,
          widget: { name: "image" },
          ...(boundaryLabel ? { label: boundaryLabel } : {}),
        }],
        outputs: [],
        properties: {},
        // The live value for the promoted widget lives HERE.
        widgets_values: [liveValue],
      }],
      links: [],
      groups: [],
      config: {},
      version: 0.4,
      definitions: {
        subgraphs: [{
          id: SUBGRAPH_ID,
          name: "Loader",
          nodes: [{
            id: 3,
            type: "LoadImage",
            pos: [0, 0], size: [100, 100], flags: {}, order: 0, mode: 0,
            inputs: [{ name: "image", type: "COMBO", link: 1, widget: { name: "image" } }],
            outputs: [],
            properties: {},
            // Stale: promotion left this behind and it is no longer updated.
            widgets_values: ["private/OLD-stale.png", "image"],
          }],
          links: [
            { id: 1, origin_id: -10, origin_slot: 0, target_id: 3, target_slot: 0, type: "COMBO" },
          ],
          inputs: [{
            name: "image",
            type: "COMBO",
            linkIds: [1],
            ...(boundaryLabel ? { label: boundaryLabel } : {}),
          }],
          outputs: [],
        }],
      },
    } as unknown as Workflow;
  }

  const placeholderValue = (wf: Workflow) =>
    (wf.nodes[0].widgets_values as unknown[])[0];

  it("aliases the value on the placeholder, not just the stale inner copy", async () => {
    const result = await obfuscateWorkflowInputPaths(
      makePromotedWorkflow("private/photo.png"), nodeTypes,
    );

    expect(createInputAliases).toHaveBeenCalledWith(
      expect.arrayContaining(["private/photo.png"]),
    );
    expect(placeholderValue(result)).toBe(".mi-deadbeef.png");
  });

  it("resolves an alias sitting on the placeholder back to its real path", async () => {
    const aliased = makePromotedWorkflow(".mi-deadbeef.png");

    expect(hasRecognizedInputAliasShape(aliased, nodeTypes)).toBe(true);
    const restored = await restoreWorkflowInputPaths(aliased, nodeTypes);

    expect(placeholderValue(restored)).toBe("private/photo.png");
  });

  it("keeps working when the boundary slot has been relabelled", async () => {
    // The promoted def's `name` is the display label, so matching on it took a
    // renamed slot back out of scope. The canonical name is what decides.
    const result = await obfuscateWorkflowInputPaths(
      makePromotedWorkflow("private/photo.png", "Source image"), nodeTypes,
    );

    expect(placeholderValue(result)).toBe(".mi-deadbeef.png");
  });

  it("round-trips an annotated subfolder pick through the placeholder", async () => {
    const annotated = "private/photo.png [input]";
    const result = await obfuscateWorkflowInputPaths(
      makePromotedWorkflow(annotated), nodeTypes,
    );
    expect(placeholderValue(result)).toBe(".mi-deadbeef.png [input]");

    const restored = await restoreWorkflowInputPaths(result, nodeTypes);
    expect(placeholderValue(restored)).toBe(annotated);
  });

  it("keeps a bypassed host's image and clears the overridden interior file that is gone", async () => {
    const wf = makePromotedWorkflow("private/photo.png");
    wf.nodes[0].mode = 4;
    const result = await obfuscateWorkflowInputPaths(wf, nodeTypes);
    expect(placeholderValue(result)).toBe(".mi-deadbeef.png");
    expect(JSON.stringify(result)).not.toContain("private/");
  });

  /**
   * "The placeholder wins" holds only where it actually HAS a value at that
   * index. Stock's _applyPromotedWidgetValues guards on `value !== undefined`,
   * so an index past the end of `widgets_values` is skipped and the inner
   * node's own value is the one that runs -- which is why instanceWidgetValues
   * truncates a trailing empty instead of padding it with null. Absent is not
   * empty, and the inner copy is then live rather than stale.
   */
  it("falls through to the inner node when the placeholder holds no value", async () => {
    const wf = makePromotedWorkflow("unused");
    wf.nodes[0].widgets_values = [];
    const inner = wf.definitions!.subgraphs![0].nodes[0];
    inner.widgets_values = ["private/photo.png", "image"];

    const result = await obfuscateWorkflowInputPaths(wf, nodeTypes);

    expect(createInputAliases).toHaveBeenCalledWith(
      expect.arrayContaining(["private/photo.png"]),
    );
    const restoredInner = result.definitions!.subgraphs![0].nodes[0];
    expect((restoredInner.widgets_values as unknown[])[0]).toBe(".mi-deadbeef.png");
    expect((result.nodes[0].widgets_values as unknown[]).length).toBe(0);
  });

  /**
   * A widget can be promoted as an INPUT rather than as a widget: the
   * placeholder draws a plain socket, the value stays on the inner node and
   * every instance of the type shares it. The two forms are told apart by
   * whether the inner input slot carries `widget` -- with no widget there is no
   * per-instance value, so the placeholder has nothing to offer and the inner
   * node is authoritative.
   */
  it("leaves a socket-promoted input to the inner node", async () => {
    const wf = makePromotedWorkflow("private/DO-NOT-TOUCH.png");
    // Not widget-backed at either end: a plain socket promotion.
    delete (wf.nodes[0].inputs[0] as { widget?: unknown }).widget;
    const inner = wf.definitions!.subgraphs![0].nodes[0];
    delete (inner.inputs![0] as { widget?: unknown }).widget;
    inner.widgets_values = ["private/photo.png", "image"];

    const result = await obfuscateWorkflowInputPaths(wf, nodeTypes);

    // The placeholder's stray value is not a promoted widget value; untouched.
    expect(placeholderValue(result)).toBe("private/DO-NOT-TOUCH.png");
    const resultInner = result.definitions!.subgraphs![0].nodes[0];
    expect((resultInner.widgets_values as unknown[])[0]).toBe(".mi-deadbeef.png");
  });

  /**
   * The stale inner copy can name a file deleted since the placeholder was
   * repointed, and the alias endpoint refuses a whole request over one missing
   * file. It is looked up apart from the files a run loads.
   */
  it("looks the stale inner copy up on its own", async () => {
    await obfuscateWorkflowInputPaths(
      makePromotedWorkflow("private/photo.png"), nodeTypes,
    );

    expect(createInputAliases).toHaveBeenCalledWith(["private/photo.png"]);
  });

  /**
   * With no alias to give it, the literal pre-repoint filename would ship
   * inside `definitions.subgraphs[*].nodes`. Nothing reads it, so it is
   * cleared. Another node's file is never put there: a run could load it.
   */
  it("clears the stale inner copy instead of shipping its filename", async () => {
    const result = await obfuscateWorkflowInputPaths(
      makePromotedWorkflow("private/photo.png"), nodeTypes,
    );

    const inner = result.definitions!.subgraphs![0].nodes[0];
    expect((inner.widgets_values as unknown[])[0]).toBe("");
    expect(JSON.stringify(result)).not.toContain("OLD-stale");
  });

  it("still aliases the inner value while any instance falls through to it", async () => {
    const wf = makePromotedWorkflow("private/photo.png");
    // A second instance with no stored value: it runs off the inner copy.
    wf.nodes.push({
      ...wf.nodes[0],
      id: 8,
      widgets_values: [],
    });
    const inner = wf.definitions!.subgraphs![0].nodes[0];
    inner.widgets_values = ["private/fallthrough.png", "image"];

    await obfuscateWorkflowInputPaths(wf, nodeTypes);

    expect(createInputAliases).toHaveBeenCalledExactlyOnceWith(
      expect.arrayContaining(["private/photo.png", "private/fallthrough.png"]),
    );
  });

  it("writes only within the placeholder's real widget values", async () => {
    // Proxy defs carry PROXY_INDEX_OFFSET-shifted indices; one reaching this
    // positional write would put a filename at index 10000 and pad 10k nulls.
    const result = await obfuscateWorkflowInputPaths(
      makePromotedWorkflow("private/photo.png"), nodeTypes,
    );

    expect((result.nodes[0].widgets_values as unknown[]).length).toBe(1);
  });
});

describe("chained promotion (a promoted widget promoted again one level up)", () => {
  const INNER_ID = "11111111-2222-3333-4444-555555555555";
  const OUTER_ID = "66666666-7777-8888-9999-aaaaaaaaaaaa";

  /**
   * Root instance of OUTER holds the live value. OUTER contains a placeholder
   * of INNER whose slot is link-driven from OUTER's boundary, and INNER holds
   * the LoadImage. Both nested levels keep a leftover value that nothing reads.
   */
  function makeChainedWorkflow(liveValue: string): Workflow {
    return {
      last_node_id: 7,
      last_link_id: 2,
      nodes: [{
        id: 7,
        type: OUTER_ID,
        pos: [0, 0], size: [100, 100], flags: {}, order: 0, mode: 0,
        inputs: [{ name: "image", type: "COMBO", link: null, widget: { name: "image" } }],
        outputs: [],
        properties: {},
        widgets_values: [liveValue],
      }],
      links: [],
      groups: [],
      config: {},
      version: 0.4,
      definitions: {
        subgraphs: [
          {
            id: OUTER_ID,
            name: "Outer",
            nodes: [{
              id: 5,
              type: INNER_ID,
              pos: [0, 0], size: [100, 100], flags: {}, order: 0, mode: 0,
              // Link-driven from OUTER's boundary, so this stored value is the
              // leftover of the second promotion and never executes.
              inputs: [{ name: "image", type: "COMBO", link: 2, widget: { name: "image" } }],
              outputs: [],
              properties: {},
              widgets_values: ["private/MID-stale.png"],
            }],
            links: [
              { id: 2, origin_id: -10, origin_slot: 0, target_id: 5, target_slot: 0, type: "COMBO" },
            ],
            inputs: [{ name: "image", type: "COMBO", linkIds: [2] }],
            outputs: [],
          },
          {
            id: INNER_ID,
            name: "Loader",
            nodes: [{
              id: 3,
              type: "LoadImage",
              pos: [0, 0], size: [100, 100], flags: {}, order: 0, mode: 0,
              inputs: [{ name: "image", type: "COMBO", link: 1, widget: { name: "image" } }],
              outputs: [],
              properties: {},
              widgets_values: ["private/INNER-stale.png", "image"],
            }],
            links: [
              { id: 1, origin_id: -10, origin_slot: 0, target_id: 3, target_slot: 0, type: "COMBO" },
            ],
            inputs: [{ name: "image", type: "COMBO", linkIds: [1] }],
            outputs: [],
          },
        ],
      },
    } as unknown as Workflow;
  }

  const subgraph = (wf: Workflow, id: string) =>
    wf.definitions!.subgraphs!.find((sg) => sg.id === id)!;

  it("does not ship either nested leftover filename", async () => {
    const result = await obfuscateWorkflowInputPaths(
      makeChainedWorkflow("private/photo.png"), nodeTypes,
    );

    // The whole point: neither leftover reaches the embedded copy, at any depth.
    expect(JSON.stringify(result)).not.toContain("MID-stale");
    expect(JSON.stringify(result)).not.toContain("INNER-stale");
    expect((result.nodes[0].widgets_values as unknown[])[0]).toBe(".mi-deadbeef.png");
  });

  it("clears the mid-level leftover", async () => {
    const result = await obfuscateWorkflowInputPaths(
      makeChainedWorkflow("private/photo.png"), nodeTypes,
    );

    const mid = subgraph(result, OUTER_ID).nodes[0];
    expect((mid.widgets_values as unknown[])[0]).toBe("");
  });

  it("clears the innermost leftover", async () => {
    const result = await obfuscateWorkflowInputPaths(
      makeChainedWorkflow("private/photo.png"), nodeTypes,
    );

    const inner = subgraph(result, INNER_ID).nodes[0];
    expect((inner.widgets_values as unknown[])[0]).toBe("");
  });

  it("asks for the one value that executes apart from the leftovers", async () => {
    await obfuscateWorkflowInputPaths(
      makeChainedWorkflow("private/photo.png"), nodeTypes,
    );

    expect(createInputAliases).toHaveBeenCalledWith(["private/photo.png"]);
  });

  it("leaves a loaded workflow's values alone on restore", async () => {
    // Restore must never "heal" a stale slot: the overwrite is obfuscate-only.
    const loaded = makeChainedWorkflow(".mi-deadbeef.png");

    const result = await restoreWorkflowInputPaths(loaded, nodeTypes);

    expect((subgraph(result, OUTER_ID).nodes[0].widgets_values as unknown[])[0])
      .toBe("private/MID-stale.png");
    expect((subgraph(result, INNER_ID).nodes[0].widgets_values as unknown[])[0])
      .toBe("private/INNER-stale.png");
  });
});

/**
 * Legacy bare subfolder values. Workflows saved before the annotation
 * convention -- and alias restores, whose table stores bare relative paths --
 * carry `sub/img.png` where the pickers now write `sub/img.png [input]`.
 * object_info only enumerates top-level input files, so the bare shape read
 * as "Missing on ComfyUI server" for a file that is right there.
 */
describe("annotateWorkflowInputPaths", () => {
  const bareWorkflow = (value: unknown): Workflow => ({
    ...workflow,
    nodes: [
      { ...workflow.nodes[0], widgets_values: [value, "image"] },
      workflow.nodes[1],
    ],
  });

  it("annotates a bare subfolder value on a LoadImage widget", () => {
    const result = annotateWorkflowInputPaths(bareWorkflow("gallery/pose.png"), nodeTypes);
    expect((result.nodes[0].widgets_values as unknown[])[0])
      .toBe("gallery/pose.png [input]");
  });

  // Reproduced against a live server: a bare path into a hidden folder read as
  // "Missing on ComfyUI server" whatever its name, and the annotated one did not.
  // The name never mattered -- these are the awkward shapes that were checked.
  it.each([
    "hidden-folder/%leading-percent.png",
    "hidden-folder/%zz-invalid-escape.png",
    "hidden-folder/%25already-encoded.png",
    "hidden-folder/a+b&c #d.png",
  ])("annotates the bare hidden-folder value %s as-is", (value) => {
    const result = annotateWorkflowInputPaths(bareWorkflow(value), nodeTypes);
    expect((result.nodes[0].widgets_values as unknown[])[0]).toBe(`${value} [input]`);
  });

  it("annotates a bare subfolder value even when a same-named file sits at the top level", () => {
    // The combo also accepts a bare-basename match, so `sub/pose.png` resolved
    // to the unrelated top-level `pose.png` and the card previewed that file.
    // The annotation pins it to the file the workflow actually names.
    const result = annotateWorkflowInputPaths(bareWorkflow("gallery/pose.png"), nodeTypes);
    expect((result.nodes[0].widgets_values as unknown[])[0]).toBe("gallery/pose.png [input]");
  });

  it("leaves a top-level value bare, as desktop ComfyUI writes it", () => {
    const source = bareWorkflow("pose.png");
    expect(annotateWorkflowInputPaths(source, nodeTypes)).toBe(source);
  });

  it("is idempotent on an already-annotated value", () => {
    const source = bareWorkflow("gallery/pose.png [input]");
    expect(annotateWorkflowInputPaths(source, nodeTypes)).toBe(source);
  });

  it("never touches an output- or temp-annotated value", () => {
    const source = bareWorkflow("renders/final.png [output]");
    expect(annotateWorkflowInputPaths(source, nodeTypes)).toBe(source);
  });

  it("annotates record-form widget values too", () => {
    const source = bareWorkflow(null);
    source.nodes[0] = {
      ...source.nodes[0],
      widgets_values: { image: "gallery/pose.png" } as never,
    };
    const result = annotateWorkflowInputPaths(source, nodeTypes);
    expect((result.nodes[0].widgets_values as Record<string, unknown>).image)
      .toBe("gallery/pose.png [input]");
  });

  it("ignores nodes that are not LoadImage-like", () => {
    const source: Workflow = {
      ...workflow,
      nodes: [{
        ...workflow.nodes[1],
        widgets_values: ["runs/batch"],
      }],
    };
    expect(annotateWorkflowInputPaths(source, nodeTypes)).toBe(source);
  });

  it("handles a subgraph definition without a nodes list through load-time path checks", async () => {
    const incomplete = { id: "incomplete-subgraph" };
    const source = {
      ...bareWorkflow("gallery/pose.png"),
      definitions: { subgraphs: [incomplete] },
    } as unknown as Workflow;

    const result = annotateWorkflowInputPaths(source, nodeTypes);
    expect((result.nodes[0].widgets_values as unknown[])[0]).toBe("gallery/pose.png [input]");
    expect(result.definitions?.subgraphs?.[0]).toBe(incomplete);
    expect(hasRecognizedPathAliasShape(result, nodeTypes)).toBe(false);

    const aliased = {
      ...source,
      nodes: [{ ...source.nodes[0], widgets_values: [".mi-deadbeef.png", "image"] }],
    };
    expect(hasRecognizedPathAliasShape(aliased, nodeTypes)).toBe(true);
    const restored = await restoreWorkflowPathAliases(aliased, nodeTypes);
    expect((restored.nodes[0].widgets_values as unknown[])[0]).toBe("private/photo.png");
    expect(restored.definitions?.subgraphs?.[0]).toBe(incomplete);
  });
});
