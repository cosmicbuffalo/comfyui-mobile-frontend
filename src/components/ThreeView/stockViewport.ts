import { Vector3 } from 'three';
import { uploadImageFile } from '@/api/client/assets';
import { StockCameras, type CameraState } from './stockCamera';
import { applyModelConfig, loadStockModel, type ModelConfig, type StockModel } from './stockModel';
import { captureViews, createCaptureRenderer, lightInfo, type SceneSettings } from './stockCapture';

export interface CameraConfig {
  cameraType?: CameraState['cameraType'];
  fov?: number;
  state?: CameraState;
  [key: string]: unknown;
}

export interface ViewportRequest {
  /** Has a `model_file` widget, as opposed to a preview of the last run's model. */
  loader: boolean;
  /** Sends screenshots, and only the camera and model otherwise. */
  capture: boolean;
  /** A loader whose value is just the camera, model and lights. */
  bare: boolean;
  model: { path: string; folder: string } | null;
  width: number;
  height: number;
  properties: Record<string, unknown>;
  /** ComfyUI's stored settings; unset ones are absent. */
  settings: Record<string, unknown>;
}

function sceneSettings({ properties, settings }: ViewportRequest): SceneSettings {
  const scene = properties['Scene Config'] as Partial<SceneSettings> | undefined;
  const light = properties['Light Config'] as { intensity?: number; hdri?: SceneSettings['hdri'] } | undefined;
  return {
    showGrid: (settings['Comfy.Load3D.ShowGrid'] as boolean | undefined) ?? true,
    backgroundColor: `#${(settings['Comfy.Load3D.BackgroundColor'] as string | undefined) ?? '282828'}`,
    ...scene,
    lightIntensity: light?.intensity ?? (settings['Comfy.Load3D.LightIntensity'] as number | undefined) ?? 3,
    hdri: light?.hdri,
  };
}

const upload = async (dataUrl: string, prefix: string) => {
  const blob = await (await fetch(dataUrl)).blob();
  const file = new File([blob], `${prefix}_${Date.now()}.png`, { type: 'image/png' });
  const { name } = await uploadImageFile(file, { type: 'temp', subfolder: 'threed' });
  return `threed/${name} [temp]`;
};

/**
 * What stock's viewport widget sends for one node, and the camera config it
 * records. Null when a capture is needed and WebGL is unavailable.
 */
export async function serializeViewport(request: ViewportRequest): Promise<{ value: unknown; cameraConfig: CameraConfig } | null> {
  const { loader, capture, width, height, properties, settings } = request;
  const renderer = capture ? createCaptureRenderer(width, height) : null;
  if (capture && !renderer) return null;

  let model: StockModel | null = null;
  try {
    const cameras = new StockCameras(width / height);
    const saved = properties['Camera Config'] as CameraConfig | undefined;
    // A preview that has never been given a model is never configured: stock
    // leaves its saved camera state alone.
    const configured = loader || request.model !== null;
    const preferred = configured ? settings['Comfy.Load3D.CameraType'] as CameraState['cameraType'] | undefined : undefined;
    const type = saved?.cameraType ?? preferred ?? 'perspective';
    cameras.toggle(type);
    cameras.setFov(saved?.fov ?? 35);
    const state = configured ? saved?.state : undefined;
    if (state) cameras.setState(state);

    if (request.model) {
      // The first load starts from the home pose and frames the model; a
      // loader restores its saved camera only if the file opened.
      cameras.reset();
      const config = properties['Model Config'] as ModelConfig | undefined;
      model = await loadStockModel(request.model.path, request.model.folder, config?.materialMode ?? 'original');
      if (model) {
        const box = model.bounds();
        cameras.frame(box.getSize(new Vector3()), box.getCenter(new Vector3()));
        cameras.resize();
        applyModelConfig(model, config);
      }
      if (state && (model || !loader)) cameras.setState(state);
    }

    const cameraState = cameras.state();
    const cameraConfig: CameraConfig = { ...(saved ?? { cameraType: type, fov: cameras.fov }), state: cameraState };
    const modelInfo = model ? [transformOf(model)] : [];
    if (request.bare) {
      return { value: { camera_info: cameraState, model_3d_info: modelInfo, light_info: lightInfo(sceneSettings(request).lightIntensity) }, cameraConfig };
    }
    let images = { image: '', mask: '', normal: '' };
    if (renderer) {
      const views = await captureViews(renderer, cameras.active, model, sceneSettings(request));
      const [image, mask, normal] = await Promise.all([
        upload(views.scene, 'scene'),
        upload(views.mask, 'scene_mask'),
        upload(views.normal, 'scene_normal'),
      ]);
      images = { image, mask, normal };
    }
    return { value: { ...images, camera_info: cameraState, recording: '', model_3d_info: modelInfo }, cameraConfig };
  } finally {
    model?.dispose();
    renderer?.dispose();
    renderer?.forceContextLoss();
  }
}

function transformOf({ object: { position, quaternion, scale } }: StockModel) {
  return {
    position: { x: position.x, y: position.y, z: position.z },
    quaternion: { x: quaternion.x, y: quaternion.y, z: quaternion.z, w: quaternion.w },
    scale: { x: scale.x, y: scale.y, z: scale.z },
  };
}
