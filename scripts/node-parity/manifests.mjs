/**
 * Upstream parity manifests.
 *
 * This frontend reimplements behaviour that lives in other people's custom-node
 * packs: their nodes are often pure client-side JavaScript, so the only way for
 * a second frontend to support them is to port the logic. That port is a copy of
 * someone else's moving target — when they change it, we silently diverge and
 * workflows quietly render or execute wrong.
 *
 * Each manifest records, in machine-checkable form, exactly what our
 * implementation assumes about a pack. `scripts/check-node-parity.mjs` clones
 * each pack fresh at its latest revision and re-verifies every assumption, so
 * drift shows up as a named failure ("we assume X, upstream no longer does")
 * rather than as a bug report months later.
 *
 * Adding a pack: list only assumptions our code actually depends on, and give
 * every one a `why` naming the file that would break. An assumption nobody
 * relies on is noise; a dependency nobody recorded is the thing this exists to
 * prevent.
 */

/**
 * @typedef {object} Assumption
 * @property {string}  id       Stable slug, referenced in failure output.
 * @property {string}  why      What breaks here if upstream changes it.
 * @property {string}  ours     The file in this repo that depends on it.
 * @property {string}  file     Path within the upstream repo.
 * @property {string}  [since]  Upstream version this behaviour first appeared in.
 *   Checking a copy older than this reports "not yet present" rather than drift,
 *   so `--local` against an older installed pack stays readable.
 * @property {RegExp[]} [contains]  Patterns that must all still be present.
 * @property {RegExp[]} [absent]    Patterns that must NOT appear.
 */

/**
 * @typedef {object} Manifest
 * @property {string} pack
 * @property {string} repo             Clone URL.
 * @property {string} verifiedVersion  Upstream version this port was written against.
 * @property {string} [versionFile]    File to read the current upstream version from.
 * @property {RegExp} [versionPattern] Capture group 1 is the version string.
 * @property {Assumption[]} assumptions
 */

/** @type {Manifest[]} */
export const MANIFESTS = [
  // ---------------------------------------------------------------------
  // ComfyUI core — the server half of the mask-editor contract, plus the
  // execution internals the progress socket reads.
  //
  // ComfyUI does not store a mask as a file. It stores it as the ALPHA CHANNEL
  // of a PNG in input/clipspace, and `/upload/mask` is what merges an uploaded
  // alpha onto the original server-side. Our editor writes into that contract
  // (src/utils/maskEditor/), and every assumption below is something the upload
  // would silently corrupt if it changed: the merge would still return 200 and
  // still produce a valid PNG, just of the wrong thing.
  //
  // `localDir` points one level above custom_nodes, so --local can check the
  // running install.
  // ---------------------------------------------------------------------
  {
    pack: 'comfyui',
    repo: 'https://github.com/comfyanonymous/ComfyUI',
    verifiedVersion: '0.45.2',
    localDir: '..',
    // cli_args.py carries no version; without a pattern the check reported no
    // upstream version at all, so a stale verifiedVersion could sit unnoticed.
    versionFile: 'comfyui_version.py',
    versionPattern: /__version__\s*=\s*["']([^"']+)["']/,
    assumptions: [
      {
        id: 'upload-mask-endpoint',
        why: 'saveMaskEdit() posts the two mask layers to /upload/mask. Without this route the mask never merges and the node points at a transparent cut-out instead of the image.',
        ours: 'src/api/client/assets.ts',
        file: 'server.py',
        contains: [/@routes\.post\("\/upload\/mask"\)/],
      },
      {
        id: 'upload-mask-merge-shape',
        why: 'The merge reads `original_ref` out of the multipart body and copies OUR alpha onto THAT file. This is why the final layer must reference the painted upload rather than the original: change the field name or the direction of the copy and every save silently masks the wrong picture.',
        ours: 'src/utils/maskEditor/session.ts',
        file: 'server.py',
        contains: [
          /original_ref\s*=\s*json\.loads\(post\.get\("original_ref"\)\)/,
          /new_alpha\s*=\s*mask_pil\.getchannel\('A'\)/,
          /original_pil\.putalpha\(new_alpha\)/,
        ],
      },
      {
        id: 'upload-mask-preserves-png-text',
        why: 'We rely on masking an image NOT destroying its embedded workflow — that is what makes "load workflow from image" still work on a masked file.',
        ours: 'src/utils/imageWorkflowMetadata.ts',
        file: 'server.py',
        contains: [/metadata\s*=\s*PngInfo\(\)[\s\S]{0,800}pnginfo=metadata/],
      },
      {
        id: 'view-channel-extraction',
        why: 'Loading an existing mask depends on /view?channel=rgb and channel=a splitting one PNG into its pixels and its alpha. There is no other way to read a stored mask back, so losing this makes every re-edit start from a blank mask.',
        ours: 'src/utils/maskEditor/clipspace.ts',
        file: 'server.py',
        contains: [/["']channel["']\s*(?:not\s+)?in\s+request\.rel_url\.query/],
      },
      {
        id: 'view-channel-a-is-alpha-not-greyscale',
        why: 'channel=a returns transparent BLACK carrying the original alpha (Image.new RGBA then putalpha), NOT a greyscale picture. readMaskAlphaInPlace therefore samples the alpha channel; sampling RGB reads 0 everywhere and inverts to a fully masked canvas for every image opened. If upstream ever switched to greyscale, our read would silently invert.',
        ours: 'src/utils/maskEditor/compose.ts',
        file: 'server.py',
        contains: [/alpha_img\s*=\s*Image\.new\('RGBA',\s*img\.size\)[\s\S]{0,120}alpha_img\.putalpha\(a\)/],
      },
      {
        id: 'view-channel-a-synthesises-opaque',
        why: 'An image with no alpha gets a=255 everywhere, which we rely on to open a plain photo with an EMPTY mask rather than a fully masked one.',
        ours: 'src/utils/maskEditor/compose.ts',
        file: 'server.py',
        contains: [/a\s*=\s*Image\.new\('L',\s*img\.size,\s*255\)/],
      },
      {
        id: 'queue-item-tuple-order',
        why: 'A queue entry is a positional tuple, and useQueue.ts reads it by index: [0] number, [1] prompt_id, [2] prompt, [3] extra_data, [4] outputs_to_execute. Nothing names those fields on the wire, so inserting one earlier in the tuple does not error anywhere — it shifts every later read, and the app starts keying jobs by a prompt that is now an integer. This is the single most silently-destructive change upstream could make to the queue.',
        ours: 'src/hooks/useQueue.ts',
        file: 'server.py',
        contains: [
          /self\.prompt_queue\.put\(\(number,\s*prompt_id,\s*prompt,\s*extra_data,\s*outputs_to_execute/,
        ],
      },
      {
        id: 'queue-served-tuple-width',
        why: 'The queue grew a sixth element (sensitive data) that is sliced back off before serving, so the API still hands out exactly the five fields we index. If that slice widens, data we never asked for reaches the client; if it narrows, outputs_to_execute goes missing.',
        ours: 'src/hooks/useQueue.ts',
        file: 'server.py',
        contains: [/def _remove_sensitive_from_queue[\s\S]{0,200}item\[:5\]/],
      },
      {
        id: 'queue-listing-keys',
        why: 'The queue poll reads queue_running and queue_pending off the /queue response. Renaming either leaves the app permanently showing an empty queue while generations run.',
        ours: 'src/api/client/queue.ts',
        file: 'server.py',
        contains: [
          /queue_info\['queue_running'\]/,
          /queue_info\['queue_pending'\]/,
        ],
      },
      {
        id: 'prompt-response-ids',
        why: 'Queueing a workflow returns the prompt_id every later lookup is keyed by, plus node_errors, which is how a rejected prompt is reported. Without prompt_id the app cannot follow the job it just submitted.',
        ours: 'src/api/client/queue.ts',
        file: 'server.py',
        contains: [/"prompt_id":\s*prompt_id,\s*"number":\s*number,\s*"node_errors"/],
      },
      {
        id: 'object-info-node-shape',
        why: 'Every widget the app renders is built from /object_info: input drives the controls, output and output_name drive the connection rows, and name/display_name label the card. A rename here does not error — nodes just render without their widgets.',
        ours: 'src/utils/widgetDefinitions.ts',
        file: 'server.py',
        contains: [
          /info\['input'\]/,
          /info\['output'\]/,
          /info\['output_name'\]/,
          /info\['display_name'\]/,
        ],
      },
      {
        id: 'websocket-lifecycle-messages',
        why: 'Live progress is driven entirely by these message types: execution_start opens a run, execution_cached marks nodes that will never report, execution_success closes it. Renaming one strands the UI mid-generation — the run never visibly ends.',
        ours: 'src/hooks/useWorkflow/execution.ts',
        file: 'execution.py',
        // 0.49.0 added a leading `run` argument for --max-concurrent-workflows
        // (comfyanonymous/ComfyUI#17488); the message names are unchanged.
        contains: [
          /add_message\((?:run, *)?"execution_start"/,
          /add_message\((?:run, *)?"execution_cached"/,
          /add_message\((?:run, *)?"execution_success"/,
        ],
      },
      {
        id: 'websocket-node-messages',
        why: 'executing/executed carry which node is running and what it produced, and execution_error is the only signal that a run failed. The queue card and the output previews are driven from them.',
        ours: 'src/hooks/useWorkflow/execution.ts',
        file: 'execution.py',
        contains: [
          /send_sync\("executing"/,
          /send_sync\("executed"/,
          /send_sync\("execution_error"/,
        ],
      },
      {
        id: 'websocket-queue-status',
        why: 'The status message carries the queue depth the app shows without polling, and is also what tells a reconnecting client the server is alive.',
        ours: 'src/hooks/useWorkflow/execution.ts',
        file: 'server.py',
        contains: [/send_sync\("status"/],
      },
      {
        id: 'progress-state-accessor',
        why: 'The progress websocket reads ComfyUI\'s own progress registry through get_progress_state() every 0.1s tick. This is an internal API with no stability promise: if it moves, every connected phone shows a generation that never advances, and nothing in our logs says why.',
        ours: 'mobile_progress_ws.py',
        file: 'comfy_execution/progress.py',
        contains: [/def get_progress_state\(/],
      },
      {
        id: 'progress-node-state-running',
        why: 'A node counts as in-flight when its state equals NodeState.Running, and the enum is compared by identity against the value stored in the registry. Rename the member or change the string and every node reads as not-running: the queue card shows 0 of N done for the whole generation.',
        ours: 'mobile_progress_ws.py',
        file: 'comfy_execution/progress.py',
        contains: [/class NodeState\(Enum\)/, /Running\s*=\s*["']running["']/],
      },
      {
        id: 'progress-registry-fields',
        why: 'The snapshot reads prompt_id, nodes (node id to a dict carrying state/value/max) and dynprompt straight off the registry object. These are attributes, not a public accessor, so a rename is invisible until the socket serves zeros.',
        ours: 'mobile_progress_ws.py',
        file: 'comfy_execution/progress.py',
        contains: [
          /self\.prompt_id\s*=/,
          /self\.dynprompt\s*=/,
          /self\.nodes\s*:/,
        ],
      },
      {
        id: 'executing-context-ids',
        why: 'Latent-shape reporting asks get_executing_context() which prompt and node are sampling right now, and reads .prompt_id and .node_id off it. It falls back to the server instance when the context is missing, so a change here degrades quietly rather than erroring — the live resolution badge just stops updating.',
        ours: 'mobile_latent_shape.py',
        file: 'comfy_execution/utils.py',
        contains: [
          /def get_executing_context\(/,
          /prompt_id\s*:\s*str/,
          /node_id\s*:\s*str/,
        ],
      },
      {
        id: 'loadimage-mask-inversion',
        why: 'The single easiest thing to get backwards: LoadImage derives its MASK from `1.0 - alpha`, so the editor has to SAVE `255 - maskAlpha`. If upstream ever stopped inverting, every mask we write would come out as its own complement. Matched loosely around the operand because the inversion has been rewritten in place at least once (`1. - mask` became `1. - torch.from_numpy(mask)`, and a fast path added `1.0 - components.alpha[..., -1]`) without the semantics moving at all — what must hold is the subtraction from one, not the expression it wraps.',
        ours: 'src/utils/maskEditor/compose.ts',
        file: 'nodes.py',
        contains: [/=\s*1\.0?\s*-\s*(?:torch\.from_numpy\()?(?:mask|components\.alpha)/],
      },
      {
        id: 'dynamic-group-indexed-inputs',
        since: '0.40.0',
        why: 'Native LoRA rows submit indexed template fields rather than the saved row-count controller or a nested list.',
        ours: 'src/utils/workflowInputs/dynamicGroups.ts',
        file: 'comfy_api/latest/_io.py',
        contains: [/io_type="COMFY_DYNAMICGROUP_V3"/, /slot_id = f"\{finalized_prefix\}\.\{row\}\.\{field_id\}"/],
      },
      {
        id: 'autogrow-template-sockets',
        since: '0.41.0',
        why: 'ReferenceMultiLatent and Krea references flatten concrete named sockets without a saved controller widget.',
        ours: 'src/utils/workflowInputs/autogrow.ts',
        file: 'comfy_api/latest/_io.py',
        contains: [/io_type="COMFY_AUTOGROW_V3"/, /class TemplatePrefix/, /class TemplateNames/, /expected_id = finalize_prefix\(curr_prefix, name\)/],
      },
      {
        id: 'node-text-envelope',
        since: '0.41.0',
        why: 'Latent size diagnostics use a big-endian node-id length followed by UTF-8 node id and text.',
        ours: 'src/hooks/useWebSocket/binaryPreview.ts',
        file: 'server.py',
        contains: [/struct\.pack\(">I", len\(node_id_bytes\)\) \+ node_id_bytes \+ text/, /send_sync\(BinaryEventTypes\.TEXT, message/],
      },
      {
        id: 'standard-3d-output-metadata',
        since: '0.40.0',
        why: 'Live and history model previews read the 3d file list alongside camera_info and model_3d_info.',
        ours: 'src/hooks/useWebSocket/outputExtraction.ts',
        file: 'comfy_api/latest/_ui.py',
        contains: [/class Saved3DModels/, /"3d": self\.results/, /"camera_info": \[self\.camera_info\]/, /"model_3d_info": list\(self\.model_3d_info\)/],
      },
      {
        id: 'preview3d-legacy-result',
        since: '0.40.0',
        why: 'Preview3D still reports an output-folder path and camera under `result`; mobile rewrites it into the 3d bucket.',
        ours: 'src/utils/model3d.ts',
        file: 'comfy_api/latest/_ui.py',
        contains: [/class PreviewUI3D\(/, /"result": \[self\.model_file, self\.camera_info, self\.bg_image_path\]/],
      },
    ],
  },

  // ---------------------------------------------------------------------
  // ComfyUI_frontend — the desktop mask editor our editor is a port of.
  //
  // NOTE ON LICENSING: that project is GPL-3 and this one is MIT, so nothing
  // here is copied. What is ported is behaviour — filenames, layer semantics,
  // and default values — reimplemented independently. These assumptions exist
  // so a change in that behaviour is reported rather than silently diverging.
  //
  // It ships to users as a built wheel with no source tree, so `--local` skips
  // it; the cloning path checks it.
  // ---------------------------------------------------------------------
  {
    pack: 'comfyui-frontend',
    repo: 'https://github.com/Comfy-Org/ComfyUI_frontend',
    verifiedVersion: '1.63.0',
    localDir: false,
    versionFile: 'package.json',
    versionPattern: /"version":\s*"([^"]+)"/,
    assumptions: [
      {
        id: 'dynamic-prompts-serialize',
        why: 'Comfy.DynamicPrompts resolves every widget whose input declares dynamicPrompts in serializeValue, which feeds only the prompt; the embedded workflow keeps the authored text. buildWorkflowPromptInputs() does the same.',
        ours: 'src/utils/workflowInputs/promptInputs.ts',
        file: 'src/extensions/core/dynamicPrompts.ts',
        contains: [
          /node\.widgets\.filter\(\(w\) => w\.dynamicPrompts\)/,
          /widget\.serializeValue = \(\) => \{\s*if \(typeof widget\.value !== 'string'\) return widget\.value\s*return processDynamicPrompt\(widget\.value\)/,
        ],
      },
      {
        id: 'dynamic-prompts-grammar',
        why: 'src/utils/dynamicPrompts.ts reimplements this grammar (stock is GPL-3, so its code is not copied): comments stripped, {a|b} chosen with Math.random and the pick processed again, backslash escapes kept then unescaped. A change to that grammar changes the text mobile sends.',
        ours: 'src/utils/dynamicPrompts.ts',
        file: 'packages/shared-frontend-utils/src/formatUtil.ts',
        contains: [
          /str\.replace\(\/\\\/\\\*\[\\s\\S\]\*\?\\\*\\\/\|\\\/\\\/\.\*\/g, ''\)/,
          /const chosenOption = options\[Math\.floor\(Math\.random\(\) \* options\.length\)\]/,
          /return result\.replace\(\/\\\\\(\[\{\}\|\]\)\/g, '\$1'\)/,
        ],
      },
      // ---------------------------------------------------------------
      // The subgraph rules our stock-compatibility work is built on.
      //
      // src/utils/__tests__/stockFrontendCompatibility.test.ts replays these
      // over ComfyUI's template corpus to decide whether a workflow we edited
      // still opens in stock. They were transcribed out of the shipped
      // bundle's sourcemaps, and until now were pinned nowhere: if stock
      // changed them, that suite would carry on confidently checking rules
      // nobody enforces any more, and report green while we shipped files
      // stock could not open.
      // ---------------------------------------------------------------
      {
        id: 'subgraph-io-nodes-defaulted',
        why: 'Loading a subgraph fills in a missing or unusable IO node before configuring it. ensureSubgraphDefinitionEnvelopes writes the same placement, so a definition reads the same whichever side completed it. Stock before 1.63.0 passes the file\'s records straight through and throws on an absent one, which is why we always write both.',
        ours: 'src/utils/subgraphDefinitionShape.ts',
        file: 'src/lib/litegraph/src/LGraph.ts',
        since: '1.63.0',
        contains: [
          /const \{ inputNode, outputNode \} = subgraphIoNodes\(\{\s*\.\.\.data,\s*nodes: this\.nodes,?\s*\}\)\s*this\.inputNode\.configure\(inputNode\)\s*this\.outputNode\.configure\(outputNode\)/,
        ],
      },
      {
        id: 'subgraph-io-node-placement',
        why: 'The defaults themselves: 75 x 100, 100 clear of the interior nodes on the input and output sides, and a record\'s own id and pinned flag are kept.',
        ours: 'src/utils/subgraphDefinitionShape.ts',
        file: 'src/lib/litegraph/src/subgraph/subgraphIoNodeDefaults.ts',
        since: '1.63.0',
        contains: [
          /const IO_NODE_WIDTH = 75\s*const IO_NODE_HEIGHT = 100\s*const IO_NODE_GAP = 100\s/,
          /left - IO_NODE_GAP - IO_NODE_WIDTH,\s*top,/,
          /\[right \+ IO_NODE_GAP, top, IO_NODE_WIDTH, IO_NODE_HEIGHT\]/,
          /id: record\?\.id \?\? id,\s*bounding: finiteBounding\(record\?\.bounding\) \?\? fallback\(\),\s*\.\.\.\(record\?\.pinned === undefined \? \{\} : \{ pinned: record\.pinned \}\)/,
        ],
      },
      {
        id: 'subgraph-io-bounding-required',
        why: 'configure itself still reads .bounding straight off its argument; only the subgraph loader above supplies a default, and only since 1.63.0. On older stock an absent IO node is a TypeError, so we keep writing the complete shape.',
        ours: 'src/utils/subgraphDefinitionShape.ts',
        file: 'src/lib/litegraph/src/subgraph/SubgraphIONodeBase.ts',
        // 1.61 writes into the layout store's geometry buffer instead of a
        // private _boundingRect; the unguarded read is the same.
        contains: [/configure\([^)]*\)\s*:\s*void\s*\{\s*(?:this\._boundingRect|nodeGeometryBuffer\(this\))\.set\(data\.bounding\)/],
      },
      {
        id: 'promoted-values-skip-undefined',
        why: 'A placeholder\'s promoted values are applied positionally, one per widget-backed input, and ONLY when the value is not undefined. Both halves matter to us: the positional walk is why instanceWidgetValues.ts keeps that list in boundary order, and the undefined check is why it truncates a trailing empty rather than padding with null — an index past the end is skipped and the inner default stands, while a null is written into the widget store and overwrites it.',
        ours: 'src/utils/instanceWidgetValues.ts',
        file: 'src/lib/litegraph/src/subgraph/SubgraphNode.ts',
        contains: [
          /_applyPromotedWidgetValues\(/,
          /widgetValues\?\.\[valueIndex\]/,
          // 1.59 also requires the widget's store entry (`&& state`); a missing one was never written either.
          /if \(value !== undefined(?: && state)?\)/,
        ],
      },
      {
        id: 'link-id-allocation',
        why: 'New link ids (outside the agent-document mode checked next) still come from advancing state.lastLinkId, one counter for the whole file (a subgraph has none of its own), but since 1.57.0 the mint skips any id already live anywhere under the root — its links and floating links and every subgraph\'s — so a definition numbered past a stale root counter no longer gets an id reissued over it. Older stock has no such check and hands out lastLinkId + 1 blind, which is why reconcileIdAllocators still raises the counter past every interior link: the files we write are opened by whatever frontend the user\'s ComfyUI pins, and on 1.57.0+ a correct counter simply means the skip never fires. If upstream ever drops the reservation check, the hazard is back on current stock too; if it stops advancing lastLinkId, the counter we write stops mattering.',
        ours: 'src/utils/idAllocation.ts',
        file: 'src/lib/litegraph/src/idAllocation.ts',
        contains: [
          /export function mintLinkId\(\s*state: LGraphState,\s*reservedIds: ReservedIds,\s*mode: NodeIdMintMode = 'sequential',?\s*\): LinkId \{\s*if \(mode === 'crdt-disjoint'\) return toLinkId\(mintCrdtDisjointId\(reservedIds\)\)\s*const lastLinkId = Number\(state\.lastLinkId\)\s*const id = mintSequentialId\(lastLinkId, reservedIds\)\s*state\.lastLinkId = toLinkId\(id\)/,
          /function mintSequentialId[\s\S]{0,200}!reservedIds\.has\(nextId\)/,
          /export function linkIdReservations[\s\S]{0,200}\[graph, \.\.\.graph\.subgraphs\.values\(\)\][\s\S]{0,80}owner\.links\.has\(linkId\)/,
          /export function observeLinkId\([\s\S]{0,120}mode: NodeIdMintMode = 'sequential',?\s*\): void \{[\s\S]{0,120}\(mode === 'sequential' \|\| id < AGENT_RESERVED_BIT\) &&\s*id > state\.lastLinkId\s*\) \{\s*state\.lastLinkId = id/,
        ],
      },
      {
        id: 'link-id-reservations-and-wrap',
        why: 'An unfinished link reserves its ID too. At the safe integer limit stock searches from one again.',
        ours: 'src/utils/idAllocation.ts',
        file: 'src/lib/litegraph/src/idAllocation.ts',
        since: '1.63.0',
        contains: [
          /owner\.links\.has\(linkId\)\s*\|\|\s*owner\.floatingLinks\.has\(linkId\)/,
          /Number\.isSafeInteger\(startAt\) && startAt > 0 \? startAt : 1/,
          /candidate === Number\.MAX_SAFE_INTEGER \? 1 : candidate \+ 1/,
        ],
      },
      {
        id: 'link-id-disjoint-mode-agent-only',
        why: 'Since 1.63.0 a graph bound to the in-app agent\'s shared document mints link ids from a random range above 2^41 and leaves lastLinkId behind. Mobile has no such document, so it mints sequentially, and it loads those files by raising the counter past the large ids, as an unbound stock graph does. If another kind of graph ever takes the disjoint range, revisit that.',
        ours: 'src/utils/idAllocation.ts',
        file: 'src/lib/litegraph/src/docBoundGraphs.ts',
        since: '1.63.0',
        contains: [/return isRootGraphDocBound\(graph\.rootGraph\.id\)\s*\?\s*'crdt-disjoint'\s*:\s*'sequential'/],
      },
      {
        id: 'link-id-reservations-root-wide',
        why: 'The other half of the check above: drawing a connection reserves against the ROOT graph, which is what makes a subgraph\'s interior ids visible to a mint made inside another subgraph. A reservation scoped to the graph being edited would bring the reissue back for ids that live in a sibling definition. Mobile mints above every id in the file for the same reason.',
        ours: 'src/utils/idAllocation.ts',
        // connectSlots moved out of LGraphNode into connectivitySystem in 1.61.
        file: 'src/lib/litegraph/src/connectivitySystem.ts',
        // The reservation is taken into a local first since 1.61.11 (a caller may now ask for an id).
        contains: [/reservedIds = linkIdReservations\(graph\.rootGraph\)[\s\S]{0,400}mintLinkId\(graph\.state, reservedIds, idMintModeFor\(graph\)\)/],
      },
      {
        id: 'clipspace-layer-filenames',
        why: 'Our four output layers use these exact names. The desktop loader recognises one of its own saves by the clipspace-painted-masked- prefix and recovers the siblings by pattern; a different name means a mask made on mobile loses its paint layer when re-opened on a desktop.',
        ours: 'src/utils/maskEditor/clipspace.ts',
        // Shared by the saver and the loader since 1.61.
        file: 'src/renderer/extensions/maskEditor/composables/layerFilenames.ts',
        contains: [
          /maskedImage:\s*`clipspace-mask-\$\{timestamp\}\.png`/,
          /paint:\s*`clipspace-paint-\$\{timestamp\}\.png`/,
          /paintedImage:\s*`clipspace-painted-\$\{timestamp\}\.png`/,
          /paintedMaskedImage:\s*`\$\{paintedMaskedImagePrefix\}\$\{timestamp\}\.png`/,
        ],
      },
      {
        id: 'clipspace-reopen-prefix',
        why: 'layerFilenamesForImage() keys off the same prefix to decide whether an image is a previous edit. If the desktop stops writing it, our re-open path stops restoring paint layers.',
        ours: 'src/utils/maskEditor/clipspace.ts',
        file: 'src/renderer/extensions/maskEditor/composables/layerFilenames.ts',
        contains: [
          /const paintedMaskedImagePrefix\s*=\s*'clipspace-painted-masked-'/,
          /if \(!inputImageFilename\.startsWith\(paintedMaskedImagePrefix\)\) return undefined/,
        ],
      },
      {
        id: 'clipspace-siblings-beside-image',
        why: 'Re-opening a previous edit reads its mask and paint siblings from the subfolder of the image the node points at, not from a fixed clipspace/. loadMaskEditorSource does the same, which is what finds the layers of a desktop save made while it uploaded to the input root.',
        ours: 'src/utils/maskEditor/session.ts',
        file: 'src/renderer/extensions/maskEditor/composables/useMaskEditorLoader.ts',
        contains: [
          /imageLayerFilenamesIfApplicable\(\s*nodeImageRef\.filename,?\s*\)/,
          /const layerSubfolder = maskLayersFromApi\s*\?\s*'clipspace'\s*:\s*\(nodeImageRef\.subfolder \?\? ''\)/,
        ],
      },
      {
        id: 'mask-alpha-inversion',
        why: 'The saved mask is 255 minus the painted alpha. Our applyMaskAlphaInPlace does the same; a change of direction upstream would mean the two frontends write opposite masks for the same strokes.',
        ours: 'src/utils/maskEditor/compose.ts',
        // Moved into the mask-editor package's createImageOutput in 1.61.
        file: 'packages/mask-editor/src/imageOutput.ts',
        contains: [/function applyMaskAsAlpha[\s\S]{0,400}imageData\.data\[i \+ 3\] = 255\s*-\s*maskData\.data\[i \+ 3\]/],
      },
      {
        id: 'mask-restore-reads-alpha-channel',
        why: 'prepareMask reads data[i + 3] -- the alpha -- when turning a channel=a render back into mask pixels, then inverts it. Ours does the same; reading any colour channel instead makes every image open fully masked.',
        ours: 'src/utils/maskEditor/compose.ts',
        file: 'packages/mask-editor/src/useCanvasManager.ts',
        contains: [/const alpha = maskData\.data\[i \+ 3\][\s\S]{0,200}maskData\.data\[i \+ 3\] = 255 - alpha/],
      },
      {
        id: 'load-splits-rgb-and-alpha',
        why: 'We load the base pixels and the existing mask from the same file via channel=rgb / channel=a, because that is how the desktop does it and how the mask is stored.',
        ours: 'src/utils/maskEditor/session.ts',
        file: 'src/renderer/extensions/maskEditor/composables/useMaskEditorLoader.ts',
        // Matched on the channel argument rather than the variable holding the
        // url: upstream renamed it (baseImageUrl -> baseUrl) with no change in
        // behaviour, and the literal pattern called that drift.
        contains: [/loadImageLayer\(\s*\w+,\s*'rgb'\)/, /loadImageLayer\(\s*\w+,\s*'a'\)/],
      },
      {
        id: 'widget-value-format',
        why: 'After a save the node\'s image widget gets createAnnotatedPath of the uploaded ref: every layer is uploaded into the clipspace subfolder, and the value is "clipspace/<name>" with no annotation, because an input root is left implicit. formatImageWidgetValue writes the same string. A bare path still resolves: folder_paths.get_annotated_filepath falls back to the input directory.',
        ours: 'src/utils/maskEditor/clipspace.ts',
        file: 'src/renderer/extensions/maskEditor/composables/useMaskEditorSaver.ts',
        contains: [
          /const CLIPSPACE_SUBFOLDER = 'clipspace'/,
          /formData\.append\('subfolder', CLIPSPACE_SUBFOLDER\)/,
          /writeImageWidgetValue\(node, createAnnotatedPath\(savedImage\)\)/,
        ],
      },
      {
        id: 'annotated-path-input-implicit',
        why: 'The rule behind the value above: the subfolder is joined on with a slash, and " [type]" is appended only for a root other than input (and never twice). formatImageWidgetValue and parseImageWidgetValue follow it, including the case-insensitive read of the three root names.',
        ours: 'src/utils/maskEditor/clipspace.ts',
        file: 'src/utils/createAnnotatedPath.ts',
        contains: [
          /const IMPLICIT_ASSET_ROOT = 'input'/,
          /const ANNOTATION_SUFFIX = \/\\s\*\\\[\(input\|output\|temp\)\\\]\\s\*\$\/i/,
          /!hasAnnotation\(filepath\) && rootFolder !== IMPLICIT_ASSET_ROOT\s*\?\s*` \[\$\{rootFolder\}\]`/,
          /subfolder \? `\$\{subfolder\}\/\$\{filename\}` : filename/,
        ],
      },
      {
        id: 'media-subfolder-not-missing',
        why: 'The missing-media scan does not flag an input value with a subfolder that the options lack, annotated or not: object_info lists top-level input files only. isServerResolvedPath gives media-upload combos the same pass, which is what keeps a bare mask save from reading as missing on the card, in the preview and at load.',
        ours: 'src/utils/annotatedPath.ts',
        file: 'src/platform/workflowErrors/missingMedia/missingMediaScan.ts',
        contains: [
          /if \(spec\.video_upload\) return 'video'\s*if \(spec\.image_upload \|\| spec\.animated_image_upload\) return 'image'\s*if \(spec\.audio_upload\) return 'audio'/,
          /if \(options\.includes\(value\) \|\| options\.includes\(filepath\)\) return false\s*return filepath\.includes\('\/'\) \? undefined : true/,
        ],
      },
      {
        id: 'tool-set',
        why: 'Our toolbar offers exactly these five tools. A new upstream tool is a feature gap worth knowing about rather than a break.',
        ours: 'src/components/MaskEditor/MaskEditorModal.tsx',
        file: 'packages/mask-editor/src/types.ts',
        contains: [
          /MaskPen\s*=\s*'pen'/,
          /PaintPen\s*=\s*'rgbPaint'/,
          /Eraser\s*=\s*'eraser'/,
          /MaskBucket\s*=\s*'paintBucket'/,
          /MaskColorFill\s*=\s*'colorSelect'/,
        ],
      },
      {
        id: 'brush-softness-scale',
        why: 'getEffectiveBrushSize/Hardness reproduce the 1.5x softness scale that keeps a soft brush\'s hard core at the requested radius. A different scale means the same brush settings paint a different edge on each frontend.',
        ours: 'src/utils/maskEditor/brush.ts',
        file: 'packages/mask-editor/src/brushUtils.ts',
        contains: [/MAX_SCALE\s*=\s*1\.5/, /\(size \* hardness\) \/ effectiveSize/],
      },
      {
        id: 'color-comparison-methods',
        why: 'Color select offers RGB / HSL / LAB matching, each normalized onto the same 0-255 tolerance scale so one slider means the same thing for all three.',
        ours: 'src/utils/maskEditor/color.ts',
        file: 'packages/mask-editor/src/types.ts',
        contains: [/Simple\s*=\s*'simple'/, /HSL\s*=\s*'hsl'/, /LAB\s*=\s*'lab'/],
      },
      {
        id: 'paint-bucket-operates-on-mask-alpha',
        why: 'Our bucket floods the MASK alpha, not the image colours — tapping a masked pixel clears instead of fills. That distinction (isFillMode) is the whole difference between the bucket and color select.',
        ours: 'src/utils/maskEditor/fill.ts',
        file: 'packages/mask-editor/src/useCanvasTools.ts',
        contains: [/const isFillMode = targetAlpha !== 255/],
      },
      {
        id: 'eraser-targets-active-layer',
        why: 'The eraser rubs out the ACTIVE layer, not both. The active layer follows the last tool that set one, so erasing after painting removes paint and erasing after masking removes mask. Erasing both would silently destroy paint strokes a user only meant to unmask.',
        ours: 'src/components/MaskEditor/maskCanvasEngine.ts',
        file: 'packages/mask-editor/src/useBrushDrawing.ts',
        contains: [
          /isRgbLayer\s*&&[\s\S]{0,120}Tools\.Eraser\s*\|\|\s*currentTool === Tools\.PaintPen/,
        ],
      },
      {
        id: 'default-brush-settings',
        why: 'A first-run mobile brush matches a first-run desktop brush. Purely cosmetic drift, but it is what makes the two feel like the same tool.',
        ours: 'src/utils/maskEditor/types.ts',
        file: 'packages/mask-editor/src/maskEditorStore.ts',
        contains: [/size:\s*10/, /opacity:\s*0\.7/, /hardness:\s*1/, /stepSize:\s*10/],
      },
    ],
  },

  // ---------------------------------------------------------------------
  // cg-use-everywhere — "Anything Everywhere" broadcast nodes.
  // Ported in src/utils/useEverywhere.ts. The Python nodes are no-ops; every
  // behaviour we reproduce lives in the pack's js/ directory.
  // ---------------------------------------------------------------------
  {
    pack: 'cg-use-everywhere',
    repo: 'https://github.com/chrisgoringe/cg-use-everywhere',
    verifiedVersion: '8.0.1',
    versionFile: 'pyproject.toml',
    versionPattern: /^version\s*=\s*"([^"]+)"/m,
    assumptions: [
      {
        id: 'node-classes',
        why: 'isUseEverywhereNode() matches these class names. A new broadcast node class would be missed, so its inputs would render as unconnected and drop out of the prompt.',
        ours: 'src/utils/useEverywhere.ts',
        file: 'use_everywhere.py',
        contains: [
          /node_id\s*=\s*"Anything Everywhere"/,
          /node_id\s*=\s*"Anything Everywhere3"/,
          /node_id\s*=\s*"Anything Everywhere\?"/,
          /node_id\s*=\s*"Prompts Everywhere"/,
          /node_id\s*=\s*"Seed Everywhere"/,
        ],
      },
      {
        id: 'nodes-are-noops',
        why: 'We drop Anything Everywhere nodes from the prompt entirely, which is only safe while they execute to nothing and declare no outputs.',
        ours: 'src/utils/buildPromptFromWorkflow.ts',
        file: 'use_everywhere.py',
        contains: [/class AnythingEverywhere\b[\s\S]*?outputs\s*=\s*\[\s*\][\s\S]*?return io\.NodeOutput\(\)/],
      },
      {
        id: 'is-uenode-predicate',
        why: 'Our class test mirrors is_UEnode: prefix match on "Anything Everywhere" plus the two named legacy types.',
        ours: 'src/utils/useEverywhere.ts',
        file: 'js/use_everywhere_utilities.js',
        contains: [
          /export function is_UEnode\(node\)/,
          /startsWith\(["']Anything Everywhere["']\)/,
          /type\s*===?\s*["']Seed Everywhere["']/,
          /type\s*===?\s*["']Prompts Everywhere["']/,
        ],
      },
      {
        id: 'ue-convert-broadcasters',
        why: 'canBroadcast() also honours properties.ue_convert, which marks a real executing node that broadcasts its outputs. We must keep such nodes in the prompt.',
        ours: 'src/utils/useEverywhere.ts',
        file: 'js/use_everywhere_utilities.js',
        contains: [/export function node_can_broadcast\(node\)[\s\S]{0,120}ue_convert/],
      },
      {
        id: 'analysis-shape',
        why: 'resolveUseEverywhereLinks() is a port of analyse_graph: broadcasters must be strictly live, sinks are unconnected connectable inputs, and the result is written to graph.extra.ue_links.',
        ours: 'src/utils/useEverywhere.ts',
        file: 'js/use_everywhere_graph_analysis.js',
        contains: [
          /node_can_broadcast\(node\)\)\.filter\(\(node\)=>node_is_live\(node,\s*false\)\)/,
          /is_connected\(input,\s*treat_bypassed_as_live,\s*node\.graph\)/,
          /is_connectable\(node,\s*input\.name\)/,
          /graph\.extra\['ue_links'\]\s*=/,
          /connect_to_bypassed/,
        ],
      },
      {
        id: 'match-rules',
        why: 'broadcastMatches() reproduces UseEverywhere.matches: self-exclusion, restrict_to, title regex, exact type equality with the string_to_combo escape and (8.0) a match on any one entry of a comma-separated input type, then input regex.',
        ours: 'src/utils/useEverywhere.ts',
        file: 'js/use_everywhere_classes.js',
        contains: [
          /matches\(node,\s*input\)\s*\{/,
          /if\s*\(this\.output\[0\]\s*==\s*node\.id\)\s*return false/,
          /if\s*\(this\.restrict_to\s*&&\s*!this\.restrict_to\.includes\(node\.id\)\)/,
          // Type matching moved into type_match(input_type) in 8.0. It is an
          // exact `==` on the raw strings, which is why our typesEqual() is
          // stricter than the app's usual token-overlap test, plus the
          // string_to_combo escape.
          /if\s*\(!this\.type_match\(input\.type\)\)\s*return false/,
          /if\s*\(this\.type\s*==\s*input_type\)\s*return true/,
          /this\.type\s*==\s*["']STRING["']\s*&&\s*input_type\s*==\s*["']COMBO["']/,
          // connect_to_flexible_inputs (default on): an input type lists options
          // and the broadcast equals one of them. Mobile always applies it.
          /connect_to_flexible_inputs[\s\S]{0,120}input_type\.split\(['"],['"]\)\)?\.find\(\s*\(?t\)?\s*=>\s*t\s*==\s*this\.type\s*\)/,
          // The input label resolution moved into an `input_name` helper in 7.8;
          // both spellings mean label -> localized_name -> name.
          /input\.label\s*\|\|\s*input\.localized_name\s*\|\|\s*input\.name|input_name\(input\)/,
        ],
      },
      {
        id: 'send-to-any',
        why: 'Pack 7.8 added send_to_any, letting a broadcast of any type feed a wildcard "*" input. We implement it; if it were removed we would over-connect.',
        ours: 'src/utils/useEverywhere.ts',
        since: '7.8',
        file: 'js/use_everywhere_classes.js',
        contains: [
          /if\s*\(!this\.type_match\(input\.type\)\)\s*return false/,
          /input_type\s*==\s*["']\*["']\s*&&\s*this\.send_to_any\)\s*return true/,
        ],
      },
      {
        id: 'priority-and-ambiguity',
        why: 'Highest priority wins and an exact tie is left unresolved. If upstream started breaking ties, inputs we leave empty would silently gain a source.',
        ours: 'src/utils/useEverywhere.ts',
        file: 'js/use_everywhere_classes.js',
        contains: [
          /matches\.sort\(\(a,b\)\s*=>\s*b\.priority-a\.priority\)/,
          /if\s*\(matches\[0\]\.priority\s*==\s*matches\[1\]\.priority\)/,
          /_ambiguities\.push\(msg\)[\s\S]{0,80}return undefined/,
        ],
      },
      {
        id: 'default-priority',
        why: 'defaultPriority() copies these weights; wrong weights would resolve ambiguous graphs differently from desktop.',
        ours: 'src/utils/useEverywhere.ts',
        file: 'js/ue_properties.js',
        contains: [
          /export function default_priority\(node\)/,
          /var p = 10/,
          /Seed Everywhere["']\s*\|\|\s*node\.type === ["']Prompts Everywhere["']\)\s*p \+= 10/,
          /p \+= 20/,
          /group_restricted > 0\)\s*p \+= 3/,
          /color_restricted > 0\)\s*p \+= 6/,
        ],
      },
      {
        id: 'connectable-opt-in',
        why: 'isConnectable() copies is_connectable: widget-backed inputs are opt-in via widget_ue_connectable, plain slots opt out via input_ue_unconnectable, and rejects_ue_links refuses everything.',
        ours: 'src/utils/useEverywhere.ts',
        file: 'js/use_everywhere_settings.js',
        contains: [
          /export function is_connectable\(node, input_name\)/,
          /node\.properties\.rejects_ue_links/,
          /widget_ue_connectable\?\.\[input_name\]/,
          /input_ue_unconnectable\?\.\[input_name\]/,
        ],
      },
      {
        id: 'bypass-resolution',
        why: 'resolveThroughBypass() copies handle_bypass: prefer the same-index input when its type matches, else the first input of that type.',
        ours: 'src/utils/useEverywhere.ts',
        file: 'js/use_everywhere_utilities.js',
        contains: [
          /function handle_bypass\(original_link, type, graph\)/,
          /parent\?\.inputs\[link\.origin_slot\]\?\.type == type/,
          /parent\.inputs\.find\(\(input\)=>input\.type==type\)\?\.link/,
        ],
      },
      {
        id: 'repeated-type-rules',
        why: 'makeRepeatedTypeRule() implements rules 0-3 for a controller broadcasting one type twice.',
        ours: 'src/utils/useEverywhere.ts',
        file: 'js/use_everywhere_classes.js',
        contains: [
          /repeated_type_rule/,
          /if \(rule == 0\)/,
          /if \(rule == 1\)/,
          /if \(rule == 2\)/,
          /if \(rule == 3\)/,
        ],
      },
      {
        id: 'legacy-type-migration',
        why: 'Saved files still carry the pre-migration types while the desktop rewrites them on load, so we must handle both spellings. Seed Everywhere becoming a real PrimitiveInt is why isUseEverywhereNode and canBroadcast differ.',
        ours: 'src/utils/useEverywhere.ts',
        file: 'js/ue_properties.js',
        contains: [
          /function convert_node_types\(node\)/,
          /node\.type=="Anything Everywhere3"[\s\S]{0,200}node\.type = "Anything Everywhere"/,
          /node\.type=="Seed Everywhere"[\s\S]{0,240}ue_convert = true/,
        ],
      },
      {
        id: 'ue-links-persisted-shape',
        why: 'The saved graph.extra.ue_links map is our cross-check oracle in tests; its field names are asserted there.',
        ours: 'src/utils/__tests__/useEverywhere.test.ts',
        file: 'js/use_everywhere_graph_analysis.js',
        contains: [
          /"downstream":node\.id,\s*"downstream_slot":index/,
          /"upstream":ue\.output\[0\],\s*"upstream_slot":ue\.output\[1\]/,
          /"controller":ue\.controller\.id/,
        ],
      },
      {
        id: 'links-are-temporary',
        why: 'We resolve broadcasts at read time and never write links into the graph, because upstream only materialises them for the duration of graphToPrompt. Its cleanup leaking is what the validator garbage collector exists to undo.',
        ours: 'src/utils/workflowValidator.ts',
        file: 'js/use_everywhere_apply.js',
        contains: [/export function convert_to_links/, /restorer/, /removeLink/],
      },
    ],
  },

  // ---------------------------------------------------------------------
  // ComfyUI-KJNodes — SetNode/GetNode wireless relays.
  // Ported in src/utils/setGetNodes.ts + collapseSetGetNodes.ts.
  // ---------------------------------------------------------------------
  {
    pack: 'comfyui-kjnodes',
    repo: 'https://github.com/kijai/ComfyUI-KJNodes',
    verifiedVersion: '1.2.6',
    versionFile: 'pyproject.toml',
    versionPattern: /^version\s*=\s*"([^"]+)"/m,
    assumptions: [
      {
        id: 'dynamic-inputs-table',
        why: 'resizeKjDynamicInputs() copies the node → (type, prefix) table and the inputcount rule from setupDynamicInputs. A node added to or dropped from that switch, or a changed prefix, leaves mobile growing the wrong sockets and the Python side raising KeyError on string_N.',
        ours: 'src/utils/kjDynamicInputs.ts',
        file: 'web/js/jsnodes.js',
        contains: [
          /function setupDynamicInputs\(node, \{ type, prefix, countWidget = "inputcount", slotOptions \} = \{\}\)/,
          /node\.addInput\(`\$\{prefix\}\$\{i\}`, type, slotOptions\)/,
          /case "ConditioningMultiCombine":[\s\S]*?prefix: "conditioning_"/,
          /case "ImageBatchMulti":\s*case "ImageAddMulti":\s*case "CrossFadeImagesMulti":\s*case "TransitionImagesMulti":[\s\S]*?type: "IMAGE", prefix: "image_"/,
          /case "ImageConcatMulti":[\s\S]*?type: "IMAGE,MASK", prefix: "image_"/,
          /case "MaskBatchMulti":[\s\S]*?type: "MASK", prefix: "mask_"/,
          /case "JoinStringMulti":[\s\S]*?type: "STRING", prefix: "string_"/,
        ],
      },
      {
        id: 'relay-node-names',
        why: 'isSetNode/isGetNode match the literal type names "SetNode" and "GetNode"; a rename would strand every relay-based workflow.',
        ours: 'src/utils/setGetNodes.ts',
        file: 'web/js/setgetnodes.js',
        contains: [/["']SetNode["']/, /["']GetNode["']/],
      },
      {
        id: 'relay-name-is-first-widget',
        why: 'getSetGetName() reads widgets_values[0] as the shared relay name, and the pairing is by that name within a scope.',
        ours: 'src/utils/setGetNodes.ts',
        file: 'web/js/setgetnodes.js',
        contains: [/widgets\[0\]/, /Constant|previousName/],
      },
    ],
  },

  // ---------------------------------------------------------------------
  // rgthree-comfy — Fast Groups Bypasser and Image Comparer.
  // The bypasser's toggles are computed client-side from group titles/colours,
  // and the comparer stores its image pairs in widgets_values.
  // ---------------------------------------------------------------------
  {
    pack: 'rgthree-comfy',
    repo: 'https://github.com/rgthree/rgthree-comfy',
    // The GitHub default branch is a stale 2023 `dev`; releases come from main.
    branch: 'main',
    verifiedVersion: '1.0.2606200020',
    versionFile: 'pyproject.toml',
    versionPattern: /^version\s*=\s*"([^"]+)"/m,
    assumptions: [
      {
        id: 'fast-groups-properties',
        why: 'The mobile Fast Groups Bypasser card reads these properties to decide which groups it controls and how they sort. They live on the shared base class, not on the bypasser subclass.',
        ours: 'src/components/WorkflowPanel/NodeCard.tsx',
        file: 'src_web/comfyui/fast_groups_muter.ts',
        contains: [
          /PROPERTY_MATCH_COLORS\s*=\s*["']matchColors["']/,
          /PROPERTY_MATCH_TITLE\s*=\s*["']matchTitle["']/,
          /PROPERTY_RESTRICTION\s*=\s*["']toggleRestriction["']/,
          /PROPERTY_SORT\s*=\s*["']sort["']/,
          /PROPERTY_SORT_CUSTOM_ALPHA\s*=\s*["']customSortAlphabet["']/,
        ],
      },
      {
        id: 'fast-groups-bypass-mode',
        why: 'Toggling a group off from mobile sets its nodes to mode 4; the bypasser must still mean "bypass" rather than "mute" (mode 2).',
        ours: 'src/utils/rgthreeModes.ts',
        file: 'src_web/comfyui/fast_groups_bypasser.ts',
        contains: [/modeOff\s*=\s*4/],
      },
      {
        id: 'fast-groups-muter-mode',
        why: 'rgthreeToggleModeOff() turns a Muter group off with NEVER (2). If the Muter ever switched to bypass, mobile would drop branches desktop passes through.',
        ours: 'src/utils/rgthreeModes.ts',
        file: 'src_web/comfyui/fast_groups_muter.ts',
        contains: [/modeOff:\s*number\s*=\s*LiteGraph\.NEVER/],
      },
      {
        id: 'fast-groups-toggle-restriction',
        why: 'planFastGroupToggle() copies doModeChange: a row counts as on when any node is ALWAYS, turning one on under "max one"/"always one" turns the rest off, and under "always one" the last row that is on refuses to turn off. A rewrite of that method changes which groups mobile leaves on.',
        ours: 'src/utils/rgthreeModes.ts',
        file: 'src_web/comfyui/fast_groups_muter.ts',
        contains: [
          /getGroupNodes\(this\.group\)\.some\(\(n\)\s*=>\s*n\.mode\s*===\s*LiteGraph\.ALWAYS\)/,
          /\.includes\(" one"\)/,
          /\.every\(\(w\)\s*=>\s*w\s*===\s*this\s*\|\|\s*!\("toggled" in w && w\.toggled\)\)/,
        ],
      },
      {
        id: 'mode-changer-rows',
        why: 'RgthreeNodeTogglerControls draws one row per node wired into a Fast Bypasser / Muter (on = mode 0) and a press turns the node on only when it sits at modeOff. A change to that rule changes what mobile toggles.',
        ours: 'src/components/WorkflowPanel/NodeCard/RgthreeNodeTogglerControls.tsx',
        file: 'src_web/comfyui/base_node_mode_changer.ts',
        contains: [
          /const value = forceValue == null \? linkedNode\.mode === this\.modeOn : forceValue;/,
          /let newValue = forceValue == null \? linkedNode\.mode === this\.modeOff : forceValue;/,
          /newValue = this\.widgets\.every\(\(w\) => !w\.value \|\| w === widget\);/,
        ],
      },
      {
        id: 'pass-through-types',
        why: 'rgthreeLinkedInputNodes() follows links through any node whose type contains Reroute, Node Combiner or Node Collector, the shouldPassThrough rule.',
        ours: 'src/utils/rgthreeModes.ts',
        file: 'src_web/comfyui/utils.ts',
        contains: [/type\.includes\("Reroute"\) \|\| type\.includes\("Node Combiner"\) \|\| type\.includes\("Node Collector"\)/],
      },
      {
        id: 'repeater-mode-change',
        why: 'followRgthreeModeChanges() repeats a Repeater\'s new mode onto its wired nodes except Relays, or onto its groups\' nodes when nothing is wired, as onModeChange does.',
        ours: 'src/utils/rgthreeModes.ts',
        file: 'src_web/comfyui/node_mode_repeater.ts',
        contains: [
          /const linkedNodes = getConnectedInputNodesAndFilterPassThroughs\(this\)\.filter\(\s*\(node\) => node\.type !== NodeTypesString\.NODE_MODE_RELAY,\s*\);/,
          /\} else if \(this\.graph\?\._groups\?\.length\) \{/,
        ],
      },
      {
        id: 'relay-stabilize',
        why: 'settleScope() runs the Relay rule: the first input sets the mode, matching mute/bypass inputs keep it, any ALWAYS makes it ALWAYS, anything else clears it; then the on_*_inputs properties map it before it reaches the Repeater.',
        ours: 'src/utils/rgthreeModes.ts',
        file: 'src_web/comfyui/node_mode_relay.ts',
        contains: [
          /\} else if \(mode === inputNode\.mode && MODE_REPEATS\.includes\(mode\)\) \{\s*continue;\s*\} else if \(inputNode\.mode === MODE_ALWAYS \|\| mode === MODE_ALWAYS\) \{\s*mode = MODE_ALWAYS;\s*\} else \{\s*mode = undefined;/,
          /\[MODE_MUTE, "on_muted_inputs"\],\s*\[MODE_BYPASS, "on_bypassed_inputs"\],\s*\[MODE_ALWAYS, "on_any_active_inputs"\],/,
        ],
      },
      {
        id: 'any-switch-sockets',
        why: 'growSwitchSockets() runs Any Switch\'s stabilize on connect: trailing empty sockets trimmed to four, one any_NN added, every socket on the wired type.',
        ours: 'src/utils/dynamicSwitchSockets.ts',
        file: 'src_web/comfyui/any_switch.ts',
        contains: [
          /removeUnusedInputsFromEnd\(this, 4\);\s*this\.addAnyInput\(\);/,
          /`any_\$\{String\(this\.inputs\.length \+ 1\)\.padStart\(2, "0"\)\}`/,
        ],
      },
      {
        id: 'image-comparer-widget-shape',
        why: 'The comparer preview reads widgets_values[0] as a list of {name, selected, url} entries.',
        ours: 'src/utils/nodeFrontendPreviews.ts',
        file: 'src_web/comfyui/image_comparer.ts',
        contains: [/selected/, /\burl\b/],
      },
      {
        id: 'power-puter-empty-schema',
        why: 'The whole reason powerPuter.ts exists: Power Puter declares no widgets in object_info, so our schema-driven prompt builder cannot see `code` or `outputs` and we inject them by hand. If upstream ever seeds FlexibleOptionalInputType with real data, the generic path would cover them and our injection could start fighting it.',
        ours: 'src/utils/workflowInputs/promptInputs.ts',
        file: 'py/power_puter.py',
        contains: [/"optional":\s*FlexibleOptionalInputType\(any_type\)/],
      },
      {
        id: 'power-puter-widget-names',
        why: 'appendPowerPuterInputs() sends the expression under `code` and the output list under `outputs`. A rename upstream means the backend reads a missing key and the node raises again.',
        ours: 'src/utils/powerPuter.ts',
        file: 'src_web/comfyui/power_puter.ts',
        contains: [
          /new OutputsWidget\("outputs"/,
          /ComfyWidgets\["STRING"\]\(\s*this,\s*"code"/,
        ],
      },
      {
        id: 'power-puter-outputs-envelope',
        why: 'We serialize the outputs widget as {outputs: [...]}, which is exactly what main() unwraps. If the backend stops reading the nested key our value shape silently stops applying and every node falls back to a single STRING output.',
        ours: 'src/utils/powerPuter.ts',
        file: 'py/power_puter.py',
        contains: [/get_dict_value\(kwargs,\s*'outputs\.outputs'/],
      },
      {
        id: 'power-puter-bool-legacy-fixup',
        why: 'parsePowerPuterOutputs() rewrites the legacy "BOOL" output type to "BOOLEAN", mirroring the compatibility fixup in the widget setter. Dropping it here while upstream still ships it would leave old workflows declaring a type nothing can connect to.',
        ours: 'src/utils/powerPuter.ts',
        file: 'src_web/comfyui/power_puter.ts',
        contains: [/o === "BOOL"\s*\?\s*"BOOLEAN"/],
      },
      {
        id: 'power-puter-output-types',
        why: 'The mobile outputs editor offers exactly this list of types, and caps the row at ten chips like upstream does.',
        ours: 'src/utils/powerPuter.ts',
        file: 'src_web/comfyui/power_puter.ts',
        contains: [
          /OUTPUT_TYPES\s*=\s*\["STRING",\s*"INT",\s*"FLOAT",\s*"BOOLEAN",\s*"\*"\]/,
          /this\.value\.outputs\.length\s*<\s*10/,
        ],
      },
    ],
  },

  // ---------------------------------------------------------------------
  // ComfyUI-VideoHelperSuite — animated latent previews.
  // The riskiest port in this list, because it is the only one where upstream
  // defines a *binary* format nobody documents, and because its hook is
  // global: once graph.extra.VHS_latentpreview is set, VHS wraps the previewer
  // for EVERY sampler, so plain image workflows stop emitting stock preview
  // frames too. Getting this envelope wrong takes latent previews down
  // everywhere, which is exactly what happened in 3.1.2 — the parser was
  // written from a prose description that dropped one 4-byte word, and stayed
  // broken for six days because the unit fixtures restated the same mistake.
  // The golden fixture (scripts/capture-vhs-latent-frame.py) now derives the
  // bytes from upstream; these assumptions guard the derivation.
  // ---------------------------------------------------------------------
  {
    pack: 'comfyui-videohelpersuite',
    repo: 'https://github.com/Kosinkadink/ComfyUI-VideoHelperSuite',
    verifiedVersion: '1.7.7',
    versionFile: 'pyproject.toml',
    versionPattern: /^version\s*=\s*"([^"]+)"/m,
    assumptions: [
      {
        id: 'latent-frame-packing',
        why: 'The exact byte layout parseBinaryPreviewMessage decodes. VHS writes TWO leading uint32s and PromptServer.encode_bytes prepends a third, which puts the frame index at 12, the Pascal node id at 16 and the JPEG at 32. Dropping any one of these writes shifts every offset.',
        ours: 'src/hooks/useWebSocket.ts',
        file: 'videohelpersuite/latent_preview.py',
        contains: [
          /message\.write\(\(1\)\.to_bytes\(length=4, byteorder='big'\)\*2\)/,
          /message\.write\(ind\.to_bytes\(length=4, byteorder='big'\)\)/,
          /message\.write\(struct\.pack\('16p', serv\.last_node_id\.encode\('ascii'\)\)\)/,
          /send_sync\(\s*server\.BinaryEventTypes\.PREVIEW_IMAGE/,
        ],
      },
      {
        id: 'latent-frame-reference-decoder',
        why: "Upstream's own JS reader is the oracle our offsets were checked against. It reads the frame relative to the Blob Comfy's api.js hands it (the wire frame from offset 8), so its 4/8/9/24 are our 12/16/17/32. If these move, ours move by the same amount.",
        ours: 'src/hooks/useWebSocket.ts',
        file: 'web/js/VHS.core.js',
        contains: [
          /const index = dv\.getUint32\(4\)/,
          /const idlen = dv\.getUint8\(8\)/,
          /dv\.buffer\.slice\(9,\s*9\+idlen\)/,
          /createImageBitmap\(e\.detail\.slice\(24\)\)/,
        ],
      },
      {
        id: 'latentpreview-event-shape',
        why: 'startVhsLatentSequence() sizes its frame buffer from `length`, drives its interval from `rate`, and keys the sequence on `id` — which must be the same node id the binary frames carry in their Pascal field, or every frame is dropped as unroutable.',
        ours: 'src/hooks/useWebSocket.ts',
        file: 'videohelpersuite/latent_preview.py',
        contains: [
          /send_sync\('VHS_latentpreview',\s*\{'length':num_images,\s*'rate':\s*self\.rate,\s*'id':\s*serv\.last_node_id\}\)/,
        ],
      },
      {
        id: 'previewer-wrap-gate',
        why: 'This is why the envelope is load-bearing rather than optional. useWorkflow.ts writes extra.VHS_latentpreview on every queued workflow when previews are on, and this hook turns that into "wrap the previewer for every sampler in the graph" — including plain image KSamplers.',
        ours: 'src/hooks/useWorkflow.ts',
        file: 'videohelpersuite/latent_preview.py',
        contains: [
          /@hook\(latent_preview, 'get_previewer'\)/,
          /prev_setting = extra_info\.get\('VHS_latentpreview', False\)/,
          /return WrappedPreviewer\(previewer, rate_setting\)/,
        ],
      },
      {
        id: 'wrapped-previewer-suppresses-stock-frames',
        why: 'decode_latent_to_preview_image() returns None on every path, so a wrapped sampler emits NO stock preview envelope at all — the VHS frames are the only ones we will ever receive. If upstream ever returns an image here we would start getting both, and the stock branch would need to win.',
        ours: 'src/hooks/useWebSocket.ts',
        file: 'videohelpersuite/latent_preview.py',
        contains: [
          /def decode_latent_to_preview_image\(self, preview_format, x0\):/,
          // Both exits: the throttled early return and the fall-through after
          // the frames have been dispatched on their own thread.
          /elif num_previews <= 0:\s*\n\s*return None/,
          /return None\s*\n\s*def process_previews/,
        ],
      },
      {
        id: 'format-widgets-option',
        why: 'getDynamicComboSubInputs() reads each format\'s extra widgets (crf, pix_fmt, …) from the `formats` option on the `format` combo, as [name, type, options?]. Without it mobile never sends them and VHS falls back to its defaults.',
        ours: 'src/utils/workflowInputs/comboValues.ts',
        file: 'videohelpersuite/nodes.py',
        contains: [/"format":\s*\(\["image\/gif",\s*"image\/webp"\]\s*\+\s*ffmpeg_formats,\s*\{'formats':\s*format_widgets\}\)/],
      },
      {
        id: 'format-widgets-recreated-on-change',
        why: 'addFormatWidgets() builds fresh widgets for the new format on every change and inserts them right after `format`; rebuildFormatWidgetNode() mirrors that by dropping the old format\'s values and sockets so the new widgets start at their defaults.',
        ours: 'src/utils/workflowInputs/dynamicComboRebuild.ts',
        file: 'web/js/VHS.core.js',
        contains: [
          /\.nodeData\?\.input\?\.required\?\.format\?\.\[1\]\?\.formats\)/,
          /this\.widgets\.splice\(formatWidgetIndex,\s*formatWidgetsCount,\s*\.\.\.newWidgets\)/,
        ],
      },
    ],
  },

  // ---------------------------------------------------------------------
  // ComfyUI-Autocomplete-Plus — one of the two tag sources behind the mobile
  // autocomplete. We do not port its logic; we consume its HTTP routes and
  // parse its CSV, which makes the *shape* of both the thing that can drift.
  // ---------------------------------------------------------------------
  {
    pack: 'comfyui-autocomplete-plus',
    repo: 'https://github.com/newtextdoc1111/ComfyUI-Autocomplete-Plus',
    verifiedVersion: '1.11.0',
    versionFile: 'pyproject.toml',
    versionPattern: /^version\s*=\s*"([^"]+)"/m,
    assumptions: [
      {
        id: 'csv-routes',
        why: 'The three routes autocompletePlusClient calls. A rename gives the mobile user an autocomplete that silently offers nothing — the client treats a 404 as "pack absent", which is indistinguishable from "route moved".',
        ours: 'src/api/autocompletePlusClient.ts',
        file: 'modules/api.py',
        contains: [
          /"\/autocomplete-plus\/csv"/,
          /"\/autocomplete-plus\/csv\/\{source\}\/\{suffix\}\/base"/,
          /"\/autocomplete-plus\/embeddings"/,
        ],
      },
      {
        id: 'tag-csv-column-order',
        why: 'fetchDanbooruTags parses positionally: tag, category, count, then a comma-joined alias list. A reordered or inserted column would not fail — it would rank suggestions by the wrong number and show aliases as categories.',
        ours: 'src/api/autocompletePlusClient.ts',
        file: 'web/js/data.js',
        contains: [/const TAGS_CSV_HEADER = 'tag,category,count,alias'/],
      },
    ],
  },

  // ---------------------------------------------------------------------
  // ComfyUI-Custom-Scripts — the other autocomplete source, and the lora
  // name list. Same relationship: their routes, our parser.
  // ---------------------------------------------------------------------
  {
    pack: 'comfyui-custom-scripts',
    repo: 'https://github.com/pythongosssss/ComfyUI-Custom-Scripts',
    verifiedVersion: '1.2.5',
    versionFile: 'pyproject.toml',
    versionPattern: /^version\s*=\s*"([^"]+)"/m,
    assumptions: [
      {
        id: 'autocomplete-and-lora-routes',
        why: 'customScriptsClient reads the user word list from one and lora names from the other. Both 404 silently into "pack not installed", so a rename removes the feature without an error anywhere.',
        ours: 'src/api/customScriptsClient.ts',
        file: 'py/autocomplete.py',
        contains: [
          /routes\.get\("\/pysssss\/autocomplete"\)/,
          /routes\.get\("\/pysssss\/loras"\)/,
        ],
      },
    ],
  },

  // ---------------------------------------------------------------------
  // ComfyUI-Impact-Pack — wildcard widgets. Desktop's extension hardcodes a
  // widget index per node class; we match on the placeholder option instead,
  // so Inspire Pack and Easy-Use nodes work without being enumerated. That
  // makes the placeholder STRING our entire detection mechanism.
  // ---------------------------------------------------------------------
  {
    pack: 'comfyui-impact-pack',
    repo: 'https://github.com/ltdrdata/ComfyUI-Impact-Pack',
    verifiedVersion: '8.28.3',
    versionFile: 'pyproject.toml',
    versionPattern: /^version\s*=\s*"([^"]+)"/m,
    assumptions: [
      {
        id: 'dynamic-input-sockets',
        why: 'growSwitchSockets() renumbers these nodes\' <prefix>N sockets and adds the next one on every connect, typed from the first wire, as onConnectionsChange does.',
        ours: 'src/utils/dynamicSwitchSockets.ts',
        file: 'js/impact-pack.js',
        contains: [
          /nodeData\.name === 'ImpactSwitch' \|\| nodeData\.name === 'LatentSwitch' \|\| nodeData\.name == 'SEGSSwitch'\) \{/,
          /input_i\.name = `\$\{input_name\}\$\{slot_i\}`/,
          /this\.addInput\(`\$\{input_name\}\$\{slot_i\}`, this\.outputs\[0\]\.type\);/,
        ],
      },
      {
        id: 'wildcard-placeholder-sentinel',
        why: 'WILDCARD_SELECT_SENTINEL is matched verbatim. If upstream rewords this string, every wildcard dropdown stops being recognised at once, on every pack that copied the convention — and the failure is silent: the widget renders as an ordinary combo with one useless option.',
        ours: 'src/utils/wildcardWidgets.ts',
        file: 'modules/impact/pipe.py',
        contains: [/"Select to add Wildcard": \(\["Select the Wildcard to add to the text"\]/],
      },
    ],
  },

  // ---------------------------------------------------------------------
  // ComfyUI-Lora-Manager — the rich model picker's metadata source. Optional:
  // without it the picker falls back to shared sidecars, so a drift here
  // degrades rather than breaks. Recorded anyway, because "degraded" here
  // means silently losing trigger words and previews.
  // ---------------------------------------------------------------------
  {
    pack: 'comfyui-lora-manager',
    repo: 'https://github.com/willmiao/ComfyUI-Lora-Manager',
    verifiedVersion: '1.2.1',
    versionFile: 'pyproject.toml',
    versionPattern: /^version\s*=\s*"([^"]+)"/m,
    assumptions: [
      {
        id: 'trigger-words-route',
        why: 'requestTriggerWords POSTs this exact path and useLoraManager swallows the rejection, so a rename drops trigger words with no error anywhere. Pinned as the registration line rather than the handler name: upstream has a second, GET, hyphenated get-trigger-words route on a different handler, so a bare identifier match would keep passing while ours 404s. The `{prefix}` we substitute is `loras`; how upstream supplies it has already changed shape once, so it is not pinned here.',
        ours: 'src/api/client/models.ts',
        file: 'py/routes/lora_routes.py',
        contains: [/"POST", "\/api\/lm\/\{prefix\}\/get_trigger_words", prefix/],
      },
      {
        id: 'dom-widget-value-envelope',
        why: 'We send the lora list and the trigger-word list as { __value__: [...] } -- the shape ComfyUI gives a DOM widget, and therefore what the desktop frontend sends. The bare array we used to send is ambiguous with a [node_id, slot] link and broke Impact Pack\'s on-prompt hook (issue #87). If upstream stops unwrapping the envelope, every lora we send is ignored and the node quietly loads none of them.',
        ours: 'src/utils/workflowInputs.ts',
        file: 'py/nodes/utils.py',
        // Quote style differs across releases; the shape is what matters.
        contains: [/isinstance\(loras_data, dict\) and ['"]__value__['"] in loras_data/],
      },
    ],
  },

  // ---------------------------------------------------------------------
  // comfyui-mxtoolkit — mxSlider keeps its value in properties and copies it
  // into Xi / Xf / isfloatX; src/utils/mxSlider.ts does the same.
  // ---------------------------------------------------------------------
  {
    pack: 'comfyui-mxtoolkit',
    repo: 'https://github.com/Smirnov75/ComfyUI-mxToolkit',
    verifiedVersion: '0.9.92',
    versionFile: 'pyproject.toml',
    versionPattern: /^version\s*=\s*"([^"]+)"/m,
    assumptions: [
      {
        id: 'slider-property-sync',
        why: 'readMxSlider() / appendMxSliderInputs() settle properties as onPropertyChanged does and send Xi = floor(value), Xf = value, isfloatX = decimals > 0, which desktop rewrites on every load.',
        ours: 'src/utils/mxSlider.ts',
        file: 'js/Slider.js',
        contains: [
          /this\.node\.onGraphConfigured = function \(\)\s*\{\s*this\.configured = true;\s*this\.onPropertyChanged\(\);/,
          /if \(this\.properties\.decimals>4\) this\.properties\.decimals = 4;/,
          /this\.widgets\[2\]\.value = \(this\.properties\.decimals > 0\)\?1:0;\s*this\.widgets\[1\]\.value = this\.properties\.value;\s*this\.widgets\[0\]\.value = Math\.floor\(this\.properties\.value\);/,
        ],
      },
      {
        id: 'slider-drag-snap',
        why: 'mxSliderEdit() places a value as valueUpdate places a drag: snapped to step/(max-min) when snap is on, clamped to the range, rounded to decimals.',
        ours: 'src/utils/mxSlider.ts',
        file: 'js/Slider.js',
        contains: [
          /let step = this\.properties\.step\/\(this\.properties\.max - this\.properties\.min\);\s*vX = Math\.round\(vX\/step\)\*step;/,
          /this\.properties\.value = Math\.round\(rn\*\(this\.properties\.min \+ \(this\.properties\.max - this\.properties\.min\) \* \(\(this\.unlock\)\?vX:this\.intpos\.x\)\)\)\/rn;/,
        ],
      },
    ],
  },
];

/** Look up one manifest by pack name. */
export function getManifest(pack) {
  return MANIFESTS.find((m) => m.pack === pack) ?? null;
}
