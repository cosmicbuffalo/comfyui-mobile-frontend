import { useState } from 'react';
import type { KjPreview as Preview } from '@/hooks/useWorkflow/state';
import { NodeCardOutputPreview } from './OutputPreview';

/** Step selection is view state; the pack's preview widget is non-serializing. */
export function KjPreview({ preview }: { preview: Preview }) {
  const [lockedStep, setLockedStep] = useState<number | null>(null);
  const frames = preview.frames;
  const selected = frames.find(frame => frame.step === lockedStep) ?? frames.at(-1);
  if (!selected) return null;
  const index = frames.indexOf(selected);
  return (
    <div className="kj-step-preview mb-3 rounded-lg border border-white/10 bg-slate-950/60 p-2">
      {selected.mime === 'video/mp4' ? (
        <video className="kj-step-video w-full rounded-lg" src={selected.src} controls autoPlay muted loop playsInline aria-label={`Sample step ${selected.step}`} />
      ) : (
        <NodeCardOutputPreview show previewImage={null} latentPreviewUrl={selected.src} displayName={`Sample step ${selected.step}`} isExecuting={false} overallProgress={null} displayNodeProgress={0} />
      )}
      <div className="flex items-center justify-between gap-2 text-sm text-slate-300">
        <span className="kj-step-label">Step {selected.step} / {preview.total}</span>
        <button type="button" className="kj-step-live min-h-11 min-w-11 px-3 text-cyan-400" aria-pressed={lockedStep === null} onClick={() => setLockedStep(null)}>Live</button>
      </div>
      <input className="kj-step-scrubber min-h-11 w-full accent-cyan-400" type="range" aria-label="Sample step" min={0} max={Math.max(0, frames.length - 1)} value={index} disabled={frames.length < 2} onChange={event => setLockedStep(frames[Number(event.target.value)].step)} />
    </div>
  );
}
