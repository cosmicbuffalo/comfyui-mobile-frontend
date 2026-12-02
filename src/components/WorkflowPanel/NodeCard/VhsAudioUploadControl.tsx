import { useEffect, useRef, useState } from 'react';
import type { WorkflowNode } from '@/api/types';
import { WidgetControl } from '@/components/InputControls/WidgetControl';
import { uploadFailureMessage, uploadImageFile } from '@/api/client';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { getInputWidgetDefinitions, getWidgetDefinitions } from '@/utils/widgetDefinitions';
import { controlInlineButtonClassName as button } from '@/components/InputControls/controlStyles';

/** VHS_LoadAudioUpload: upload plus VHS's server-side audio trim route. */
export function VhsAudioUploadControl({ node, disabled }: { node: WorkflowNode; disabled: boolean }) {
  const types = useWorkflowStore(s => s.nodeTypes);
  const update = useWorkflowStore(s => s.updateNodeWidget);
  const defs = [...getInputWidgetDefinitions(types, node), ...getWidgetDefinitions(types, node)];
  const audio = defs.find(d => d.name === 'audio');
  const start = defs.find(d => d.name === 'start_time');
  const duration = defs.find(d => d.name === 'duration');
  const filename = String(audio?.value ?? '').replace(/\\/g, '/');
  const input = useRef<HTMLInputElement>(null);
  const request = useRef(0);
  const current = useRef({ disabled, connected: audio?.connected, key: node.itemKey });
  useEffect(() => { current.current = { disabled, connected: audio?.connected, key: node.itemKey }; }, [disabled, audio?.connected, node.itemKey]);
  useEffect(() => () => { request.current++; }, [node.itemKey]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const blocked = disabled || audio?.connected || audio?.widgetIndex == null;
  const upload = async (file: File) => {
    if (blocked || !node.itemKey || !audio) return;
    const id = ++request.current;
    setBusy(true); setError('');
    try {
      const data = await uploadImageFile(file, { type: 'input' });
      if (request.current !== id || current.current.disabled || current.current.connected || current.current.key !== node.itemKey) return;
      // Desktop deliberately selects only the returned name, even if subfolder is present.
      const name = data.name || (data as { filename?: string }).filename || file.name;
      // Like addToCombo on desktop, make an uploaded file a valid picker choice.
      // This is object_info UI metadata, never an extra workflow property.
      useWorkflowStore.setState(state => {
        const type = state.nodeTypes?.[node.type];
        const definition = type?.input.required?.audio;
        if (!state.nodeTypes || !type || !definition || !Array.isArray(definition[0]) || definition[0].includes(name)) return {};
        return { nodeTypes: { ...state.nodeTypes, [node.type]: { ...type, input: { ...type.input,
          required: { ...type.input.required, audio: [[...definition[0], name], definition[1]] },
        } } } };
      });
      update(node.itemKey, audio.widgetIndex, name, 'audio');
    } catch (error) {
      if (request.current === id) setError(uploadFailureMessage(error, 'Unable to upload audio. Try again.'));
    } finally { if (request.current === id) setBusy(false); }
  };
  const params = new URLSearchParams({ filename, type: 'input', start_time: String(start?.connected ? 0 : start?.value ?? 0), duration: String(duration?.connected ? 0 : duration?.value ?? 0) });
  return <section className="vhs-audio-upload-control space-y-2" aria-label="Audio preview">
    {audio && !audio.connected && <WidgetControl key={audio.widgetIndex}
      name={audio.name} type={audio.type} value={audio.value} options={audio.options} disabled={disabled}
      onChange={value => {
        if (disabled || audio.connected || !node.itemKey) return;
        update(node.itemKey, audio.widgetIndex, value, 'audio');
      }} />}
    <input ref={input} className="vhs-audio-upload hidden" type="file" accept="audio/mpeg,audio/wav,audio/x-wav,audio/ogg"
      disabled={blocked || busy} onChange={e => { const file = e.target.files?.[0]; e.target.value = ''; if (file) void upload(file); }} />
    <button type="button" className={button} disabled={blocked || busy} onClick={() => input.current?.click()}>{busy ? 'Uploading…' : 'Load audio'}</button>
    {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
    {filename && !audio?.connected && <audio className="vhs-audio-player w-full" controls preload="none" src={`/vhs/viewaudio?${params}`} />}
  </section>;
}
