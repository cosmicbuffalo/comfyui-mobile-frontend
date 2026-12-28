import { getComfySettings } from '@/api/comfySettingsClient';
import { setAccountLocalItem } from '@/utils/accountLocalStorage';
import { applyFloatRoundingSettings } from '@/utils/workflowInputs/numberWidgetOptions';

// Stock's Comfy.Workflow.NamedValuesRestore (default true). The last value read
// is remembered for a start where the server cannot be asked.
const REMEMBERED_KEY = 'cueforge-named-values-restore';

function remembered(): boolean {
  try {
    return localStorage.getItem(REMEMBERED_KEY) !== 'false';
  } catch {
    return true;
  }
}

let namedValuesRestore = remembered();

export function namedValuesRestoreEnabled(): boolean {
  return namedValuesRestore;
}

/** Takes the user's stored settings; an unset one has stock's default. */
export function applyStockSettings(settings: Record<string, unknown>): void {
  namedValuesRestore = Boolean(settings['Comfy.Workflow.NamedValuesRestore'] ?? true);
  try {
    setAccountLocalItem(REMEMBERED_KEY, String(namedValuesRestore));
  } catch {
    // Without storage, only an offline start misses the setting.
  }
  applyFloatRoundingSettings(settings);
}

/** Reads the stored settings once; if that fails, the ones in force stay. */
export function loadStockSettings(): Promise<void> {
  return getComfySettings().then(applyStockSettings).catch(() => {});
}
