/* eslint-disable @typescript-eslint/no-explicit-any */
// Menus, toasts and dialogs extensions open imperatively (LiteGraph.ContextMenu,
// extensionManager.toast, app.ui.dialog). They are plain DOM because the
// callers expect synchronous construction and an element back, not React state.

import { Z_LAYERS } from '@/components/zLayers';
import { t } from '@/i18n';

const MENU_ATTR = 'data-dom-host-menu';
const OVER_EVERYTHING = Z_LAYERS.panelDialog + 50;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function closeAllContextMenus() {
  for (const menu of document.querySelectorAll(`[${MENU_ATTR}]`)) menu.remove();
}

/**
 * LiteGraph.ContextMenu(values, options): each value is null (separator), a
 * string, or `{ content, callback, disabled, submenu }`. Shown as a bottom
 * sheet, which is how this app presents every menu on a phone.
 */
export function showContextMenu(values: unknown[], options: Record<string, any> = {}): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  if (!options.parentMenu) closeAllContextMenus();
  const backdrop = el('div', 'fixed inset-0 flex items-end justify-center bg-black/40');
  backdrop.setAttribute(MENU_ATTR, '');
  backdrop.style.zIndex = String(OVER_EVERYTHING);
  const sheet = el('div', 'w-full max-w-md max-h-[70vh] overflow-y-auto rounded-t-2xl border border-white/10 bg-slate-900 p-2 pb-[max(env(safe-area-inset-bottom),0.5rem)] shadow-xl');
  sheet.setAttribute('role', 'menu');
  if (options.title) sheet.append(el('div', 'px-3 py-2 text-xs font-semibold uppercase tracking-wide text-slate-400', String(options.title)));
  for (const value of values ?? []) {
    if (value == null) { sheet.append(el('div', 'my-1 h-px bg-white/10')); continue; }
    const item: any = typeof value === 'string' ? { content: value } : value;
    const label = String(item.content ?? item.title ?? item.value ?? '');
    const button = el('button', 'block w-full rounded-lg px-3 py-3 text-left text-sm text-slate-100 hover:bg-white/5 active:bg-white/10 disabled:opacity-40', label.replace(/<[^>]*>/g, ''));
    button.type = 'button';
    button.setAttribute('role', 'menuitem');
    button.disabled = !!item.disabled;
    if (item.submenu || item.has_submenu) button.textContent += ' ›';
    button.addEventListener('click', (event) => {
      const keep = item.callback?.call(button, value, options, event, null, options.node);
      if (item.submenu?.options) {
        showContextMenu(item.submenu.options, { ...item.submenu, parentMenu: true, callback: item.submenu.callback ?? options.callback });
        backdrop.remove();
        return;
      }
      options.callback?.call(button, value, options, event, null, options.node);
      if (keep !== true) backdrop.remove();
    });
    sheet.append(button);
  }
  backdrop.addEventListener('click', (event) => { if (event.target === backdrop) backdrop.remove(); });
  backdrop.append(sheet);
  document.body.append(backdrop);
  return backdrop;
}

const SEVERITY_STYLE: Record<string, string> = {
  error: 'border-red-400/40 bg-red-950/95 text-red-100',
  warn: 'border-amber-400/40 bg-amber-950/95 text-amber-100',
  success: 'border-emerald-400/40 bg-emerald-950/95 text-emerald-100',
  info: 'border-white/10 bg-slate-900/95 text-slate-100',
};

let toastStack: HTMLElement | null = null;

/** extensionManager.toast.add({ severity, summary, detail, life }). */
export function showToast(message: unknown) {
  if (typeof document === 'undefined') return;
  const m: any = typeof message === 'string' ? { detail: message } : message ?? {};
  if (!toastStack || !toastStack.isConnected) {
    toastStack = el('div', 'pointer-events-none fixed inset-x-0 top-[max(env(safe-area-inset-top),0.75rem)] flex flex-col items-center gap-2 px-4');
    toastStack.style.zIndex = String(OVER_EVERYTHING + 10);
    toastStack.setAttribute('aria-live', 'polite');
    document.body.append(toastStack);
  }
  const toast = el('div', `pointer-events-auto w-full max-w-md rounded-xl border px-4 py-3 text-sm shadow-lg ${SEVERITY_STYLE[m.severity] ?? SEVERITY_STYLE.info}`);
  if (m.summary) toast.append(el('div', 'font-semibold', String(m.summary)));
  if (m.detail) toast.append(el('div', m.summary ? 'mt-0.5 opacity-90' : '', String(m.detail)));
  toast.addEventListener('click', () => toast.remove());
  toastStack.append(toast);
  const life = Number(m.life ?? (m.severity === 'error' ? 8000 : 4000));
  if (Number.isFinite(life) && life > 0) setTimeout(() => toast.remove(), life);
}

let dialog: HTMLElement | null = null;

/** app.ui.dialog.show(html | element). */
export function showDialog(content: unknown) {
  if (typeof document === 'undefined') return;
  closeDialog();
  dialog = el('div', 'fixed inset-0 flex items-center justify-center bg-black/60 p-4');
  dialog.style.zIndex = String(OVER_EVERYTHING);
  const card = el('div', 'max-h-[85vh] w-full max-w-lg overflow-auto rounded-2xl border border-white/10 bg-slate-900 p-4 text-sm text-slate-100 shadow-xl');
  card.setAttribute('role', 'dialog');
  const body = el('div', '');
  if (content instanceof Node) body.append(content);
  else if (Array.isArray(content)) body.append(...content.filter((c): c is Node => c instanceof Node));
  else body.textContent = String(content ?? '');
  const close = el('button', 'mt-4 w-full rounded-lg border border-white/10 bg-slate-800 px-3 py-2 text-slate-100', t('Close'));
  close.type = 'button';
  close.addEventListener('click', closeDialog);
  card.append(body, close);
  dialog.append(card);
  document.body.append(dialog);
}

export function closeDialog() {
  dialog?.remove();
  dialog = null;
}
