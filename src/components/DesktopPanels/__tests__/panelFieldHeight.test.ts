import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

const touchRule = readFileSync(resolve(__dirname, '../../../index.css'), 'utf8').match(/:where\(\[data-panel-widget\]\)[^{]*\{[^}]*\}/)![0];

function heightOf(field: HTMLElement) {
  return getComputedStyle(field).height;
}

function mount(packCss: string) {
  const style = document.createElement('style');
  style.textContent = `${touchRule}\n${packCss}`;
  const slot = document.createElement('div');
  slot.setAttribute('data-panel-widget', '');
  slot.innerHTML = '<select class="sized"></select><input class="sized"><input class="plain"><input type="checkbox" class="check">';
  document.head.append(style);
  document.body.append(slot);
  return { slot, done: () => { style.remove(); slot.remove(); } };
}

it("gives a hosted panel's single-line fields the touch height when the pack sized none", () => {
  const { slot, done } = mount('');
  expect(heightOf(slot.querySelector('.plain')!)).toBe('44px');
  expect(heightOf(slot.querySelector('select')!)).toBe('44px');
  expect(heightOf(slot.querySelector('.check')!)).not.toBe('44px');
  done();
});

it("keeps the height a pack gave its fields, so a card of fixed-height rows keeps its rows", () => {
  const { slot, done } = mount('.sized{height:26px}');
  expect(heightOf(slot.querySelector('select')!)).toBe('26px');
  expect(heightOf(slot.querySelector('input.sized')!)).toBe('26px');
  expect(heightOf(slot.querySelector('.plain')!)).toBe('44px');
  done();
});

const css = readFileSync(resolve(__dirname, '../../../index.css'), 'utf8');
const paddingRules = [...css.matchAll(/\[data-widget-id\]:where\(\[data-panel-widget\]\) :where\((?:textarea|input)[^{]*\{[^}]*\}/g)].map((m) => m[0]).join('\n');
// The app's reset, which is what leaves a pack's field with no padding.
const RESET = 'textarea,input{padding:0}';

function mountFields(packCss: string) {
  const style = document.createElement('style');
  style.textContent = `${RESET}\n${paddingRules}\n${packCss}`;
  const slot = document.createElement('div');
  slot.setAttribute('data-panel-widget', '');
  slot.setAttribute('data-widget-id', 'w1');
  slot.innerHTML = '<textarea class="plain-area"></textarea><textarea class="pack-area"></textarea><input class="plain-input"><input type="checkbox" class="check">';
  document.head.append(style);
  document.body.append(slot);
  return { slot, done: () => { style.remove(); slot.remove(); } };
}

it("keeps a hosted panel's text off the edge of its field", () => {
  const { slot, done } = mountFields('');
  expect(getComputedStyle(slot.querySelector('.plain-area')!).paddingLeft).toBe('10px');
  expect(getComputedStyle(slot.querySelector('.plain-area')!).paddingTop).toBe('8px');
  expect(getComputedStyle(slot.querySelector('.plain-input')!).paddingLeft).toBe('10px');
  expect(getComputedStyle(slot.querySelector('.check')!).paddingLeft).toBe('0px');
  done();
});

it('leaves the rows the app draws for a panel as they are', () => {
  const { slot, done } = mountFields('');
  slot.removeAttribute('data-widget-id');
  expect(getComputedStyle(slot.querySelector('.plain-input')!).paddingLeft).toBe('0px');
  done();
});

it('leaves the padding a pack gave its own field', () => {
  const { slot, done } = mountFields('.pack-area{padding:3px}');
  expect(getComputedStyle(slot.querySelector('.pack-area')!).paddingLeft).toBe('3px');
  expect(getComputedStyle(slot.querySelector('.plain-area')!).paddingLeft).toBe('10px');
  done();
});
