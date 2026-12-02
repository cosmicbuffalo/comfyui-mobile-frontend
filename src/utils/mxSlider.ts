import type { WorkflowNode } from '@/api/types';

// comfyui-mxtoolkit's mxSlider keeps its value in node.properties and its JS
// copies it into the Xi / Xf / isfloatX widgets the Python reads, on every load
// (onGraphConfigured -> onPropertyChanged) and after a drag. Ported from
// js/Slider.js.

export const MX_SLIDER = 'mxSlider';
export const MX_SLIDER_WIDGETS = ['Xi', 'Xf', 'isfloatX'];

export interface MxSliderState {
  value: number;
  min: number;
  max: number;
  step: number;
  decimals: number;
  snap: boolean;
}

/** properties as onPropertyChanged leaves them. */
export function readMxSlider(node: WorkflowNode): MxSliderState {
  const p = (node.properties ?? {}) as Record<string, unknown>;
  const min = Number(p.min ?? 0);
  let step = Number(p.step ?? 1);
  if (!(step > 0)) step = 1;
  let max = Number(p.max ?? 100);
  if (min >= max) max = min + step;
  let value = Number(p.value ?? 20);
  if (Number.isNaN(value)) value = min;
  const decimals = Math.max(0, Math.min(4, Math.floor(Number(p.decimals ?? 0)) || 0));
  value = Math.round(10 ** decimals * value) / 10 ** decimals;
  return { value, min, max, step, decimals, snap: p.snap !== false };
}

/** The widget values onPropertyChanged writes for a state. */
function widgetValues(state: MxSliderState): [number, number, number] {
  return [Math.floor(state.value), state.value, state.decimals > 0 ? 1 : 0];
}

/**
 * A value set from mobile, placed the way a drag places it (valueUpdate):
 * snapped to the step when snap is on, inside min..max, rounded to decimals.
 */
export function mxSliderEdit(node: WorkflowNode, requested: number): { value: number; widgets: Record<number, number> } {
  const state = readMxSlider(node);
  let x = (requested - state.min) / (state.max - state.min);
  if (state.snap) {
    const step = state.step / (state.max - state.min);
    x = Math.round(x / step) * step;
  }
  x = Math.max(0, Math.min(1, x));
  const rn = 10 ** state.decimals;
  const value = Math.round(rn * (state.min + (state.max - state.min) * x)) / rn;
  const [xi, xf, isFloat] = widgetValues({ ...state, value });
  return { value, widgets: { 0: xi, 1: xf, 2: isFloat } };
}

/** Desktop rewrites the three widgets from properties on load, so the prompt does too. */
export function appendMxSliderInputs(node: WorkflowNode, classType: string, inputs: Record<string, unknown>): void {
  if (classType !== MX_SLIDER || node.properties?.value === undefined) return;
  const [xi, xf, isFloat] = widgetValues(readMxSlider(node));
  const values: Record<string, number> = { Xi: xi, Xf: xf, isfloatX: isFloat };
  for (const name of MX_SLIDER_WIDGETS) {
    if (!Array.isArray(inputs[name])) inputs[name] = values[name];
  }
}
