import { afterEach, describe, expect, it, vi } from 'vitest';
import { UploadRefusedError, refusalMessage, uploadFailureMessage, uploadRefusal } from '../uploadRefusal';
import { responseErrorMessage } from '../errorMessage';
import { ensureLocaleLoaded, useLocaleStore } from '@/i18n';
import { uploadClipspaceImage, uploadImageFile } from '../assets';

// The auth node's upload refusals carry a code; each gets a sentence saying who
// can do it or why it was refused, instead of a generic "upload failed".

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('uploadRefusal', () => {
  it.each([
    ['upload_route_admin_only', 403, 'Only an administrator can upload'],
    ['not_your_file', 403, 'belongs to another account'],
    ['upload_destination_refused', 403, 'outside the input folder'],
  ])('explains %s', async (code, status, words) => {
    const refusal = await uploadRefusal(json(status, { error: code, code, reason: 'node reason' }));
    expect(refusal).toBeInstanceOf(UploadRefusedError);
    expect(refusal?.code).toBe(code);
    expect(refusal?.status).toBe(status);
    expect(refusal?.message).toContain(words);
  });

  it('leaves every other failure to the caller', async () => {
    expect(await uploadRefusal(json(403, { error: 'Access denied' }))).toBeNull();
    expect(await uploadRefusal(json(409, { error: 'Destination already exists' }))).toBeNull();
    expect(await uploadRefusal(json(500, { error: 'not_your_file' }))).toBeNull();
    expect(await uploadRefusal(new Response('nope', { status: 403 }))).toBeNull();
  });

  it('does not consume the body the caller may still read', async () => {
    const response = json(403, { error: 'Access denied' });
    await uploadRefusal(response);
    expect(await response.json()).toEqual({ error: 'Access denied' });
  });

  it('picks the refusal message over a fallback', () => {
    const refusal = new UploadRefusedError('not_your_file', 403, 'specific');
    expect(uploadFailureMessage(refusal, 'generic')).toBe('specific');
    expect(uploadFailureMessage(new Error('boom'), 'generic')).toBe('generic');
  });
});

describe('the app’s uploads', () => {
  it('uploadImageFile throws the refusal', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(403, { error: 'not_your_file' })));
    await expect(uploadImageFile(new File(['x'], 'a.png'), { type: 'input', overwrite: true }))
      .rejects.toBeInstanceOf(UploadRefusedError);
  });

  it('uploadImageFile keeps its generic error for anything else', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(500, { error: 'disk full' })));
    await expect(uploadImageFile(new File(['x'], 'a.png'))).rejects.toThrow('Failed to upload image');
  });

  it('mask-editor layer uploads throw the refusal', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(403, { error: 'upload_destination_refused' })));
    await expect(uploadClipspaceImage(new Blob(['x']), 'paint.png', { filename: 'a.png', subfolder: '', type: 'input' }))
      .rejects.toBeInstanceOf(UploadRefusedError);
  });
});

describe('refusalMessage', () => {
  afterEach(() => useLocaleStore.getState().setLocale('en'));

  it('words a known code in the app language', async () => {
    await ensureLocaleLoaded('ja');
    const body = { error: 'admin_required', code: 'admin_required', reason: 'This needs an administrator account.' };
    expect(refusalMessage(body)).toBe('This needs an administrator account.');
    useLocaleStore.getState().setLocale('ja');
    expect(refusalMessage(body)).toBe('管理者アカウントが必要です。');
    expect(responseErrorMessage(body)).toBe('管理者アカウントが必要です。');
  });

  it('carries the server numbers and names through the translation', async () => {
    await ensureLocaleLoaded('ko');
    useLocaleStore.getState().setLocale('ko');
    expect(refusalMessage({ code: 'queue_limit_reached', queued: 3, limit: 3 })).toContain('3개');
    expect(refusalMessage({ code: 'pack_route_admin_only', pack: 'some-pack' })).toContain('some-pack');
  });

  it('falls back to the server reason for a code it does not know', () => {
    useLocaleStore.getState().setLocale('ja');
    const body = { error: 'newer_code', code: 'newer_code', reason: 'A newer refusal.' };
    expect(refusalMessage(body)).toBeNull();
    expect(responseErrorMessage(body)).toBe('A newer refusal.');
  });
});
