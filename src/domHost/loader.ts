// Finds and imports the desktop extensions that draw panels for the node
// types in a workflow.
//
// ComfyUI mounts each pack's web directory at /extensions/<pack folder>/, and
// object_info reports each node's python_module as custom_nodes.<pack folder>,
// so a node type leads straight to the scripts that decorate it. Only packs a
// workflow needs are imported: an extension can patch globals and add styles
// the moment it loads, and modules cannot be unloaded.

import type { NodeTypes, Workflow } from '@/api/types';
import { candidatePacks, candidateTypes, type NodePackMap } from './candidates';
import { EXTENSION_WAIT_LIMIT_MS, registeredExtensions, setLoadingPack, withinWaitLimit, type ComfyExtension } from './runtime/app';

let extensionList: Promise<string[]> | null = null;
let extensionReadFailed = false;
let packReadFailed = false;

/**
 * Whether the last read of the extension list or of the pack map did not get
 * an answer (a server still starting, a dropped connection). What was found
 * without it is not final: a type may yet turn out to be one a pack registers.
 */
export const discoveryReadFailed = () => extensionReadFailed || packReadFailed;
const importedPacks = new Map<string, Promise<string | null>>();

/**
 * GET /api/extensions, as api.getExtensions does. A good answer is cached for
 * the page; a failed read gives an empty list this time and is asked again next.
 */
export function listExtensions(): Promise<string[]> {
  if (extensionList) return extensionList;
  const request = fetch('/api/extensions', { cache: 'no-store' })
    .then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    })
    .then((list: unknown) => {
      extensionReadFailed = false;
      return Array.isArray(list) ? list.filter((p): p is string => typeof p === 'string') : [];
    })
    .catch(() => {
      if (extensionList === request) extensionList = null;
      extensionReadFailed = true;
      return [] as string[];
    });
  extensionList = request;
  return request;
}

const resolvedPacks: NodePackMap = {};

/**
 * Asks the server which pack each candidate type's scripts belong to, for the
 * types not asked about yet. On an older server (or any failure) the map
 * stays without them and `python_module` is used instead.
 */
export async function resolveNodePacks(workflow: Workflow, nodeTypes: NodeTypes): Promise<NodePackMap> {
  const missing = candidateTypes(workflow, nodeTypes).filter((type) => !(type in resolvedPacks));
  if (missing.length) {
    try {
      const response = await fetch('/mobile/api/node-packs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ types: missing }) });
      const body = response.ok ? await response.json() : null;
      packReadFailed = !response.ok;
      const answered = body && typeof body.packs === 'object' ? body.packs as Record<string, unknown> : {};
      for (const type of missing) {
        const pack = answered[type];
        if (typeof pack === 'string' || pack === null) resolvedPacks[type] = pack;
      }
    } catch { packReadFailed = true; /* fall back to python_module */ }
  } else {
    // Nothing to ask for this workflow: an earlier workflow's failed read says
    // nothing about it.
    packReadFailed = false;
  }
  return resolvedPacks;
}

export function scriptsForPack(paths: string[], pack: string): string[] {
  const prefix = `/extensions/${pack}/`;
  return paths.filter((p) => p.startsWith(prefix) && /\.m?js$/.test(p));
}

/**
 * Packs worth running for a workflow: those owning a node type this app has
 * no panel of its own for, and that ship frontend scripts.
 */
export function packsToRun(workflow: Workflow, nodeTypes: NodeTypes, paths: string[], packMap?: NodePackMap): string[] {
  return [...candidatePacks(workflow, nodeTypes, packMap)].filter((pack) => scriptsForPack(paths, pack).length).sort();
}

const ADDED_SCRIPT_WAIT_MS = 15000;

/**
 * Watches for classic scripts added to the page (a library a pack's module
 * loads with a script tag, which desktop has long finished loading before any
 * node is built). The returned function resolves once each has loaded or failed.
 */
export function watchAddedScripts(): () => Promise<void> {
  const loading: Promise<void>[] = [];
  const note = (records: MutationRecord[]) => {
    for (const record of records) for (const node of record.addedNodes) {
      if (!(node instanceof HTMLScriptElement) || !node.src) continue;
      loading.push(new Promise((resolve) => {
        node.addEventListener('load', () => resolve(), { once: true });
        node.addEventListener('error', () => resolve(), { once: true });
      }));
    }
  };
  const observer = new MutationObserver(note);
  observer.observe(document.documentElement, { childList: true, subtree: true });
  return async () => {
    note(observer.takeRecords());
    observer.disconnect();
    await Promise.race([Promise.all(loading), new Promise((resolve) => setTimeout(resolve, ADDED_SCRIPT_WAIT_MS))]);
  };
}

/**
 * Imports a pack's scripts (all of them, in parallel, as stock does) and
 * returns the extensions they registered. A failing script is reported, not
 * fatal: the rest of the pack may still work.
 */
export async function importPack(pack: string, paths: string[]): Promise<{ extensions: ComfyExtension[]; error: string | null }> {
  const before = new Set(registeredExtensions());
  if (!importedPacks.has(pack)) {
    importedPacks.set(pack, (async () => {
      // Module code runs as the pack's own: queue wrappers it installs are attributed to it.
      setLoadingPack(pack);
      let results: PromiseSettledResult<unknown>[];
      const addedScripts = watchAddedScripts();
      try { results = await Promise.allSettled(scriptsForPack(paths, pack).map((path) => import(/* @vite-ignore */ path))); } finally { setLoadingPack(null); }
      await addedScripts();
      const failures = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      for (const failure of failures) console.error(`[mobile extension host] ${pack} script failed to load`, failure.reason);
      return failures.length ? String(failures[0].reason?.message ?? failures[0].reason) : null;
    })());
  }
  const waited = await withinWaitLimit(importedPacks.get(pack)!, `${pack} scripts did not finish loading within ${EXTENSION_WAIT_LIMIT_MS / 1000} seconds`);
  // A pack that is still loading at the limit is a load error; what it registers later is not waited for.
  const error = typeof waited === 'object' && waited !== null ? waited.limit : waited;
  return { extensions: registeredExtensions().filter((e) => !before.has(e)), error };
}
