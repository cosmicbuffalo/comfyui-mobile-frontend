import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ensureLocaleLoaded, useLocaleStore } from '@/i18n';
import {
  createUserWorkflowFolder,
  deleteUserWorkflow,
  deleteUserWorkflowFolder,
  renameUserWorkflowEntry,
} from '@/api/client';

function answer(status: number, body: unknown = {}) {
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }) as Response));
}

describe('My Workflows errors', () => {
  beforeAll(async () => {
    await ensureLocaleLoaded('ja');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    useLocaleStore.getState().setLocale('en');
  });

  it('says a refused rename is a permission matter, not a generic failure', async () => {
    answer(403);
    await expect(renameUserWorkflowEntry('a.json', 'b.json'))
      .rejects.toThrow("You don't have permission to change this workflow.");
  });

  it('keeps the name clash for a rename onto an existing name', async () => {
    answer(409);
    await expect(renameUserWorkflowEntry('a.json', 'b.json'))
      .rejects.toThrow('A file or folder with that name already exists');
  });

  it('translates the errors it throws', async () => {
    useLocaleStore.getState().setLocale('ja');
    answer(500);
    await expect(renameUserWorkflowEntry('a.json', 'b.json')).rejects.toThrow('名前を変更できませんでした');
    await expect(deleteUserWorkflow('a.json')).rejects.toThrow('ワークフローを削除できませんでした');
    await expect(createUserWorkflowFolder('x')).rejects.toThrow('フォルダーを作成できませんでした');
  });

  it('reports the folder route by its status, not its English error text', async () => {
    useLocaleStore.getState().setLocale('ja');
    answer(409, { error: 'A file or folder with that name already exists' });
    await expect(createUserWorkflowFolder('x')).rejects.toThrow('同じ名前のファイルまたはフォルダーが既にあります');
    answer(404, { error: 'Folder not found' });
    await expect(deleteUserWorkflowFolder('x')).rejects.toThrow('そのワークフローまたはフォルダーはもう存在しません。');
  });
});
