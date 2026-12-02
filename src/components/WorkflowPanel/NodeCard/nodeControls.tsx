import { Suspense, type ComponentType, type ReactNode } from 'react';
import type { WorkflowNode } from '@/api/types';
import { lazyPanel } from '@/components/lazyPanel';
import { MX_SLIDER, MX_SLIDER_WIDGETS } from '@/utils/mxSlider';
import { RGTHREE_FAST_BYPASSER, RGTHREE_FAST_MUTER } from '@/utils/rgthreeModes';
import { CrLoraStackControls } from './CrLoraStackControls';
import { CustomComboControl } from './CustomComboControl';
import { GoogleTranslateControl } from './GoogleTranslateControl';
import { ImpactSegsPickerControl } from './ImpactSegsPickerControl';
import { VhsAudioUploadControl } from './VhsAudioUploadControl';
import { LtxLoraControls } from './LtxLoraControls';
import { MaskRectAreaControl } from './MaskRectAreaControl';
import { MxSliderControl } from './MxSliderControl';
import { RgthreeNodeTogglerControls } from './RgthreeNodeTogglerControls';
import { VhsAudioControl } from './VhsAudioControl';

const CameraControls = lazyPanel(() => import('@/components/ThreeView/CameraControls'), { prefetch: false });
const BoundingBoxControls = lazyPanel(() => import('@/components/InputControls/BoundingBoxControls'), { prefetch: false });

interface ControlProps {
  node: WorkflowNode;
  disabled: boolean;
}

/** A widget the card would draw itself, with the slot it was read from. */
export interface RenderWidgetDescriptor extends ParameterWidget {
  widgetIndex: number;
  type: string;
  options?: Record<string, unknown> | unknown[];
  source: 'input' | 'widget';
}

/** What the card wires onto a widget row: error, promotion, row menu and pin. */
export interface WidgetExtras {
  hasError: boolean;
  isPromoted: boolean;
  labelAccessory: ReactNode;
  isPinned: boolean;
  onTogglePin?: () => void;
}

interface RenderProps extends ControlProps {
  onChange: (updates: Record<number, unknown>) => void;
  t: (key: string) => string;
  /** Every visible widget the card would draw itself, owned or not. */
  widgets: readonly RenderWidgetDescriptor[];
  /** `options` replaces the widget's own when it is pinned. */
  widgetExtras: (widget: RenderWidgetDescriptor, options?: RenderWidgetDescriptor['options']) => WidgetExtras;
  onWidgetChange: (widget: RenderWidgetDescriptor) => (value: unknown) => void;
}

interface ParameterWidget {
  name: string;
  inputName?: string;
  value: unknown;
}

interface NodeControl {
  owns?: true | readonly string[] | RegExp;
  alwaysShow?: boolean;
  render?: (props: RenderProps) => ReactNode;
}

function renderControl(Control: ComponentType<ControlProps>) {
  return ({ node, disabled }: ControlProps) => <Control node={node} disabled={disabled} />;
}

const renderCamera: NodeControl['render'] = ({ node, disabled, onChange }) => (
  <Suspense fallback={<div className="h-72" />}><CameraControls node={node} onChange={onChange} disabled={disabled} /></Suspense>
);

// One entry for every type in a set. scripts/native-node-types.mjs reads the set.
const forTypes = (types: ReadonlySet<string>, control: NodeControl) => Object.fromEntries([...types].map(type => [type, control]));

export const nodeControls: Readonly<Record<string, NodeControl>> = {
  ...forTypes(new Set([RGTHREE_FAST_BYPASSER, RGTHREE_FAST_MUTER]), { alwaysShow: true, render: renderControl(RgthreeNodeTogglerControls) }),
  [MX_SLIDER]: { owns: MX_SLIDER_WIDGETS, alwaysShow: true, render: renderControl(MxSliderControl) },
  // Drawn by NodeCard and the normal widget rows: lora rows, trigger chips, group toggles, outputs chips.
  ...forTypes(new Set([
    'Lora Loader (LoraManager)', 'LoRA Text Loader (LoraManager)', 'Lora Stacker (LoraManager)', 'WanVideo Lora Select (LoraManager)',
    'TriggerWord Toggle (LoraManager)', 'Power Lora Loader (rgthree)', 'Power Puter (rgthree)', 'Fast Groups Bypasser (rgthree)',
    'Fast Groups Muter (rgthree)',
  ]), {}),
  'CR LoRA Stack': {
    owns: true,
    render: ({ disabled, widgets, widgetExtras, onWidgetChange }) => (
      <CrLoraStackControls disabled={disabled} widgets={widgets} widgetExtras={widgetExtras} onWidgetChange={onWidgetChange} />
    ),
  },
  CameraAngle: { render: renderCamera },
  CreateCameraInfo: { render: renderCamera },
  CreateBoundingBoxes: {
    owns: ['editor_state', 'last_incoming'],
    render: ({ node, disabled, onChange }) => (
      <Suspense fallback={<div className="h-72" />}><BoundingBoxControls node={node} onChange={onChange} disabled={disabled} /></Suspense>
    ),
  },
  CustomCombo: { owns: true, alwaysShow: true, render: renderControl(CustomComboControl) },
  VHS_LoadAudioUpload: {
    owns: ['audio'],
    render: ({ node, disabled }) => <VhsAudioUploadControl key={node.itemKey} node={node} disabled={disabled} />,
  },
  VHS_LoadAudio: { owns: ['audio_file'], render: renderControl(VhsAudioControl) },
  ImpactSEGSPicker: { render: renderControl(ImpactSegsPickerControl) },
  MaskRectArea: { owns: ['x', 'y', 'width', 'height', 'blur_radius'], render: renderControl(MaskRectAreaControl) },
  GoogleTranslateTextNode: { render: renderControl(GoogleTranslateControl) },
  GoogleTranslateCLIPTextEncodeNode: { render: renderControl(GoogleTranslateControl) },
  LTX_lora_loader: { owns: ['stack_data'], alwaysShow: true, render: renderControl(LtxLoraControls) },
};

export function ownsWidget(owns: NodeControl['owns'], name: string): boolean {
  if (owns instanceof RegExp) return owns.test(name);
  return owns === true || (owns?.includes(name) ?? false);
}
