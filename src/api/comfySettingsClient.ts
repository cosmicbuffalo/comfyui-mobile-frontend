// ComfyUI's per-user settings (app/app_settings.py): the same
// comfy.settings.json desktop's Settings dialog reads and writes, so a value
// set here is the one desktop sees.

const settingUrl = (id: string) => `/api/settings/${encodeURIComponent(id)}`;

/** Every stored setting. Unset settings are absent, not defaulted. */
export async function getComfySettings(): Promise<Record<string, unknown>> {
  const response = await fetch('/api/settings', { cache: 'no-store' });
  if (!response.ok) throw new Error('Failed to read ComfyUI settings');
  return response.json();
}

/** Stores one setting; the body is the JSON value itself. */
export async function setComfySetting(id: string, value: unknown): Promise<void> {
  const response = await fetch(settingUrl(id), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(value),
  });
  if (!response.ok) throw new Error(`Failed to save ComfyUI setting ${id}`);
}
