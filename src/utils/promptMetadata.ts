import type { WorkflowNode } from '@/api/types';

const repoIdPattern = /^[a-zA-Z0-9](?:[a-zA-Z0-9._-]*[a-zA-Z0-9])?$/;
const usernamePattern = /^(?!-)(?!.*--)[a-zA-Z0-9-]+(?<!-)$/;
const gitHashPattern = /^[0-9a-f]{4,40}$/i;
const semverPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\da-z-]+(?:\.[\da-z-]+)*))?(?:\+([\da-z-]+(?:\.[\da-z-]+)*))?$/;
const isRepoId = (value: unknown): value is string => typeof value === 'string'
  && value.length <= 100 && repoIdPattern.test(value);

/** Stock workflowSchema's pack identity validation, used by both prompt builders. */
// An untitled node carries its definition's display name, as LiteGraph titles it.
export function buildPromptMetadata(node: WorkflowNode, classType: string, displayName?: string) {
  const properties = node.properties ?? {};
  const meta: { title: string; cnr_id?: string; aux_id?: string; ver?: string } = {
    title: node.title ?? displayName ?? classType,
  };
  if (isRepoId(properties.cnr_id)) meta.cnr_id = properties.cnr_id;
  if (typeof properties.aux_id === 'string') {
    const [username, repo, extra] = properties.aux_id.split('/');
    if (username && username.length <= 39 && usernamePattern.test(username) && isRepoId(repo) && extra === undefined) {
      meta.aux_id = properties.aux_id;
    }
  }
  if (typeof properties.ver === 'string') {
    const version = properties.ver.replace(/^v/, '');
    if (properties.ver === 'unknown' || semverPattern.test(version) || gitHashPattern.test(version)) meta.ver = version;
  }
  return meta;
}
