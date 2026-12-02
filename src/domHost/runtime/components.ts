/* eslint-disable @typescript-eslint/no-explicit-any */
// Ports of stock's legacy UI components (scripts/ui/components/*.ts) and
// image metadata readers (scripts/metadata/{png,webp}.ts), which extensions
// import through the /scripts shims. They are ported line for line so a pack
// that builds a toolbar or reads a dropped image's text chunks gets stock's
// objects; where a pack puts them (app.menu, the settings dialog) is chrome
// the host does not provide, and those reads are recorded separately.

type ClassList = string | string[] | Record<string, boolean>;

/** ui/utils.ts $el, applyClasses and toggleElement; utils.ts prop. */
export interface UiUtils {
  $el: (tag: string, propsOrChildren?: any, children?: any) => HTMLElement;
  applyClasses: (element: HTMLElement, classList: ClassList, ...required: string[]) => void;
  prop: <T>(target: object, name: string, defaultValue: T, onChanged?: (v: T, p: T) => void) => T;
}

export function toggleElement<T>(element: HTMLElement, { onHide, onShow }: { onHide?: (el: HTMLElement) => void; onShow?: (el: HTMLElement, value: NonNullable<T>) => void } = {}) {
  let placeholder: Comment | undefined;
  return (value: T) => {
    if (value) {
      if (placeholder) {
        placeholder.replaceWith(element);
        placeholder = undefined;
      }
      onShow?.(element, value as NonNullable<T>);
    } else {
      placeholder ??= document.createComment('');
      element.replaceWith(placeholder);
      onHide?.(element);
    }
  };
}

export function createComponents({ $el, applyClasses, prop }: UiUtils) {
  class ComfyPopup extends EventTarget {
    element = $el('div.comfyui-popup');
    open: boolean;
    children: HTMLElement[];
    target: HTMLElement;
    ignoreTarget: boolean;
    container: HTMLElement;
    position: string;
    closeOnEscape: boolean;
    horizontal: string;
    classList: ClassList;

    constructor({ target, container = document.body, classList = '', ignoreTarget = true, closeOnEscape = true, position = 'absolute', horizontal = 'left' }: any, ...children: HTMLElement[]) {
      super();
      this.target = target;
      this.ignoreTarget = ignoreTarget;
      this.container = container;
      this.position = position;
      this.closeOnEscape = closeOnEscape;
      this.horizontal = horizontal;
      container.append(this.element);
      this.children = prop(this, 'children', children, () => {
        this.element.replaceChildren(...this.children);
        this.update();
      });
      this.classList = prop(this, 'classList', classList, () => applyClasses(this.element, this.classList, 'comfyui-popup', horizontal));
      this.open = prop(this, 'open', false, (v, o) => {
        if (v === o) return;
        if (v) this._show();
        else this._hide();
      });
    }

    toggle() { this.open = !this.open; }

    private _hide() {
      this.element.classList.remove('open');
      window.removeEventListener('resize', this.update);
      window.removeEventListener('click', this._clickHandler, { capture: true });
      window.removeEventListener('keydown', this._escHandler, { capture: true });
      this.dispatchEvent(new CustomEvent('close'));
      this.dispatchEvent(new CustomEvent('change'));
    }

    private _show() {
      this.element.classList.add('open');
      this.update();
      window.addEventListener('resize', this.update);
      window.addEventListener('click', this._clickHandler, { capture: true });
      if (this.closeOnEscape) window.addEventListener('keydown', this._escHandler, { capture: true });
      this.dispatchEvent(new CustomEvent('open'));
      this.dispatchEvent(new CustomEvent('change'));
    }

    private _escHandler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        this.open = false;
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    };

    private _clickHandler = (e: MouseEvent) => {
      const target = e.target;
      if (target instanceof Node && !this.element.contains(target) && this.ignoreTarget && !this.target.contains(target)) this.open = false;
    };

    update = () => {
      const rect = this.target.getBoundingClientRect();
      this.element.style.setProperty('--bottom', 'unset');
      if (this.position === 'absolute') {
        if (this.horizontal === 'left') this.element.style.setProperty('--left', rect.left + 'px');
        else this.element.style.setProperty('--left', rect.right - this.element.clientWidth + 'px');
        this.element.style.setProperty('--top', rect.bottom + 'px');
        this.element.style.setProperty('--limit', rect.bottom + 'px');
      } else {
        this.element.style.setProperty('--left', 0 + 'px');
        this.element.style.setProperty('--top', rect.height + 'px');
        this.element.style.setProperty('--limit', rect.height + 'px');
      }
      const thisRect = this.element.getBoundingClientRect();
      if (thisRect.height < 30) {
        this.element.style.setProperty('--top', 'unset');
        this.element.style.setProperty('--bottom', rect.height + 5 + 'px');
        this.element.style.setProperty('--limit', rect.height + 5 + 'px');
      }
    };
  }

  class ComfyButton {
    private _over = 0;
    private _popupOpen = false;
    isOver = false;
    iconElement = $el('i.mdi');
    contentElement = $el('span');
    popup?: ComfyPopup;
    element: HTMLElement;
    overIcon?: string;
    iconSize?: number;
    content?: string | HTMLElement;
    icon?: string;
    tooltip?: string;
    classList: ClassList;
    hidden: boolean;
    enabled: boolean;
    action?: (e: Event, btn: ComfyButton) => void;

    constructor({ icon, overIcon, iconSize, content, tooltip, action, classList = 'comfyui-button', visibilitySetting, app, enabled = true }: any) {
      this.element = $el('button', {
        onmouseenter: () => { this.isOver = true; if (this.overIcon) this.updateIcon(); },
        onmouseleave: () => { this.isOver = false; if (this.overIcon) this.updateIcon(); },
      }, [this.iconElement, this.contentElement]);
      this.icon = prop(this, 'icon', icon, toggleElement(this.iconElement, { onShow: this.updateIcon }));
      this.overIcon = prop(this, 'overIcon', overIcon, () => { if (this.isOver) this.updateIcon(); });
      this.iconSize = prop(this, 'iconSize', iconSize, this.updateIcon);
      this.content = prop(this, 'content', content, toggleElement<string | HTMLElement | undefined>(this.contentElement, {
        onShow: (el, v) => { if (typeof v === 'string') el.textContent = v; else el.replaceChildren(v); },
      }));
      this.tooltip = prop(this, 'tooltip', tooltip, (v) => { if (v) this.element.title = v; else this.element.removeAttribute('title'); });
      if (tooltip !== undefined) this.element.setAttribute('aria-label', tooltip);
      this.classList = prop(this, 'classList', classList, this.updateClasses);
      this.hidden = prop(this, 'hidden', false, this.updateClasses);
      this.enabled = prop(this, 'enabled', enabled, () => {
        this.updateClasses();
        (this.element as HTMLButtonElement).disabled = !this.enabled;
      });
      this.action = prop(this, 'action', action);
      this.element.addEventListener('click', (e) => {
        if (this.popup && !this._over) this.popup.toggle();
        this.action?.(e, this);
      });
      if (visibilitySetting?.id && app) {
        const settingUpdated = () => { this.hidden = app.ui.settings.getSettingValue(visibilitySetting.id) !== visibilitySetting.showValue; };
        app.ui.settings.addEventListener?.(visibilitySetting.id + '.change', settingUpdated);
        settingUpdated();
      }
    }

    updateIcon = () => (this.iconElement.className = `mdi mdi-${(this.isOver && this.overIcon) || this.icon}${this.iconSize ? ' mdi-' + this.iconSize + 'px' : ''}`);
    updateClasses = () => {
      const internalClasses = [];
      if (this.hidden) internalClasses.push('hidden');
      if (!this.enabled) internalClasses.push('disabled');
      if (this.popup) internalClasses.push(this._popupOpen ? 'popup-open' : 'popup-closed');
      applyClasses(this.element, this.classList, ...internalClasses);
    };

    withPopup(popup: ComfyPopup, mode: 'click' | 'hover' = 'click') {
      this.popup = popup;
      if (mode === 'hover') {
        for (const el of [this.element, popup.element]) {
          el.addEventListener('mouseenter', () => { popup.open = !!++this._over; });
          el.addEventListener('mouseleave', () => { popup.open = !!--this._over; });
        }
      }
      popup.addEventListener('change', () => {
        this._popupOpen = popup.open;
        this.updateClasses();
      });
      return this;
    }
  }

  class ComfyButtonGroup {
    element = $el('div.comfyui-button-group');
    buttons: (HTMLElement | ComfyButton)[];
    constructor(...buttons: (HTMLElement | ComfyButton)[]) {
      this.buttons = prop(this, 'buttons', buttons, () => this.update());
    }
    insert(button: ComfyButton, index: number) { this.buttons.splice(index, 0, button); this.update(); }
    append(button: ComfyButton) { this.buttons.push(button); this.update(); }
    remove(indexOrButton: ComfyButton | number) {
      if (typeof indexOrButton !== 'number') indexOrButton = this.buttons.indexOf(indexOrButton);
      if (indexOrButton > -1) {
        const r = this.buttons.splice(indexOrButton, 1);
        this.update();
        return r;
      }
    }
    update() { this.element.replaceChildren(...this.buttons.map((b) => (b instanceof HTMLElement ? b : b.element))); }
  }

  class ComfySplitButton {
    arrow: ComfyButton;
    element: HTMLElement;
    popup: ComfyPopup;
    items: Array<HTMLElement | ComfyButton>;
    constructor({ primary, mode, horizontal = 'left', position = 'relative' }: any, ...items: Array<HTMLElement | ComfyButton>) {
      this.arrow = new ComfyButton({ icon: 'chevron-down' });
      this.element = $el('div.comfyui-split-button' + (mode === 'hover' ? '.hover' : ''), [
        $el('div.comfyui-split-primary', { ariaLabel: 'Queue current workflow' }, primary.element),
        $el('div.comfyui-split-arrow', { ariaLabel: 'Open extra opens', ariaHasPopup: 'true' }, this.arrow.element),
      ]);
      this.popup = new ComfyPopup({
        target: this.element,
        container: position === 'relative' ? this.element : document.body,
        classList: 'comfyui-split-button-popup' + (mode === 'hover' ? ' hover' : ''),
        closeOnEscape: mode === 'click',
        position,
        horizontal,
      });
      this.arrow.withPopup(this.popup, mode);
      this.items = prop(this, 'items', items, () => this.update());
    }
    update() { this.popup.element.replaceChildren(...this.items.map((b) => ('element' in b ? b.element : b))); }
  }

  return { ComfyPopup, ComfyButton, ComfyButtonGroup, ComfySplitButton };
}

async function decompressZlib(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const decompressed = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(decompressed).arrayBuffer());
}

export async function getFromPngBuffer(buffer: ArrayBuffer): Promise<Record<string, string>> {
  const pngData = new Uint8Array(buffer);
  const dataView = new DataView(pngData.buffer);
  if (dataView.getUint32(0) !== 0x89504e47) {
    console.error('Not a valid PNG file');
    return {};
  }
  let offset = 8;
  const chunks: Record<string, string> = {};
  while (offset < pngData.length) {
    const length = dataView.getUint32(offset);
    const type = String.fromCharCode(...pngData.slice(offset + 4, offset + 8));
    const chunkEnd = offset + 8 + length;
    if (type === 'IEND') break;
    if (chunkEnd > pngData.length) {
      console.error(`PNG chunk "${type}" runs past the end of the file`);
      break;
    }
    if (type === 'tEXt' || type === 'comf' || type === 'iTXt') {
      const keywordLength = pngData.subarray(offset + 8, chunkEnd).indexOf(0);
      if (keywordLength === -1) {
        console.error(`PNG chunk "${type}" has an unterminated keyword`);
        offset += 12 + length;
        continue;
      }
      const keywordEnd = offset + 8 + keywordLength;
      const keyword = String.fromCharCode(...pngData.slice(offset + 8, keywordEnd));
      let textStart = keywordEnd + 1;
      let isCompressed = false;
      let compressionMethod = 0;
      if (type === 'iTXt') {
        isCompressed = pngData[textStart] === 1;
        compressionMethod = pngData[textStart + 1];
        textStart += 2;
        while (pngData[textStart] !== 0 && textStart < chunkEnd) textStart++;
        if (textStart < chunkEnd) textStart++;
        while (pngData[textStart] !== 0 && textStart < chunkEnd) textStart++;
        if (textStart < chunkEnd) textStart++;
      }
      let content = pngData.slice(textStart, chunkEnd);
      if (isCompressed) {
        if (compressionMethod !== 0) {
          console.warn(`Unsupported compression method ${compressionMethod} for iTXt chunk "${keyword}"`);
          offset += 12 + length;
          continue;
        }
        try {
          content = await decompressZlib(content);
        } catch (e) {
          console.error(`Failed to decompress iTXt chunk "${keyword}":`, e);
          offset += 12 + length;
          continue;
        }
      }
      chunks[keyword] = new TextDecoder('utf-8').decode(content);
    }
    offset += 12 + length;
  }
  return chunks;
}

export async function getFromPngFile(file: Blob): Promise<Record<string, string>> {
  return new Promise<Record<string, string>>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = async (event) => {
      const buffer = event.target?.result;
      if (!(buffer instanceof ArrayBuffer)) {
        reject(new Error('Failed to read file as ArrayBuffer'));
        return;
      }
      try {
        resolve(await getFromPngBuffer(buffer));
      } catch (error) {
        reject(error);
      }
    };
    reader.onerror = () => reject(reader.error);
    reader.onabort = () => reject(new Error('FileReader aborted'));
    reader.readAsArrayBuffer(file);
  });
}

function parseExifData(exifData: Uint8Array) {
  const isLittleEndian = String.fromCharCode(...exifData.slice(0, 2)) === 'II';
  const readInt = (offset: number, length: 2 | 4) => {
    const arr = exifData.slice(offset, offset + length);
    const view = new DataView(arr.buffer, arr.byteOffset, arr.byteLength);
    return length === 2 ? view.getUint16(0, isLittleEndian) : view.getUint32(0, isLittleEndian);
  };
  const ifdOffset = readInt(4, 4);
  const numEntries = readInt(ifdOffset, 2);
  const result: Record<number, string | undefined> = {};
  for (let i = 0; i < numEntries; i++) {
    const entryOffset = ifdOffset + 2 + i * 12;
    const tag = readInt(entryOffset, 2);
    const type = readInt(entryOffset + 2, 2);
    const numValues = readInt(entryOffset + 4, 4);
    const valueOffset = readInt(entryOffset + 8, 4);
    result[tag] = type === 2 ? new TextDecoder('utf-8').decode(exifData.subarray(valueOffset, valueOffset + numValues - 1)) : undefined;
  }
  return result;
}

export function getFromWebpFile(file: Blob) {
  return file.arrayBuffer().then((buffer): Record<string, string> => {
    const webp = new Uint8Array(buffer);
    const dataView = new DataView(webp.buffer);
    if (dataView.getUint32(0) !== 0x52494646 || dataView.getUint32(8) !== 0x57454250) {
      console.error('Not a valid WEBP file');
      return {};
    }
    let offset = 12;
    const chunks: Record<string, string> = {};
    while (offset < webp.length) {
      const chunkLength = dataView.getUint32(offset + 4, true);
      const chunkType = String.fromCharCode(...webp.slice(offset, offset + 4));
      if (chunkType === 'EXIF') {
        let exifOffset = offset + 8;
        let exifLength = chunkLength;
        if (String.fromCharCode(...webp.slice(exifOffset, exifOffset + 6)) === 'Exif\0\0') {
          exifOffset += 6;
          exifLength -= 6;
        }
        const data = parseExifData(webp.slice(exifOffset, exifOffset + exifLength));
        for (const key in data) {
          const value = data[Number(key)];
          if (typeof value === 'string') {
            const index = value.indexOf(':');
            chunks[value.slice(0, index)] = value.slice(index + 1);
          }
        }
        break;
      }
      offset += 8 + chunkLength + (chunkLength % 2);
    }
    return chunks;
  }).catch((): Record<string, string> => ({}));
}
