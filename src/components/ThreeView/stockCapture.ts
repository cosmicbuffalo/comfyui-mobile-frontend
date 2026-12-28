import * as THREE from 'three';
import { EXRLoader } from 'three/examples/jsm/loaders/EXRLoader.js';
import { HDRLoader } from 'three/examples/jsm/loaders/HDRLoader.js';
import { viewUrl, type StockModel } from './stockModel';
import { splitPathAnnotation } from '@/utils/annotatedPath';

export interface SceneSettings {
  showGrid: boolean;
  backgroundColor: string;
  backgroundImage?: string;
  backgroundRenderMode?: 'tiled' | 'panorama';
  lightIntensity: number;
  hdri?: { enabled?: boolean; hdriPath?: string; showAsBackground?: boolean; intensity?: number };
}

/** Stock's lights: each one's share of the intensity setting, and where it stands. */
const LIGHTS: Array<[number, [number, number, number] | null]> = [
  [0.5, null], [0.8, [0, 10, 10]], [0.5, [0, 10, -10]], [0.3, [-10, 0, 0]], [0.3, [10, 0, 0]], [0.2, [0, -10, 0]],
];

/** The same lights as stock (1.62) describes them to a node. */
export function lightInfo(intensity: number) {
  const entries = LIGHTS.map(([share, position]) => ({ color: '#ffffff', intensity: intensity * share, position }));
  return {
    lights: entries.flatMap(({ color, intensity: own, position }) => (position ? [{
      type: 'directional',
      color,
      intensity: own,
      position: { x: position[0], y: position[1], z: position[2] },
      target: { x: 0, y: 0, z: 0 },
      castShadow: false,
    }] : [])),
    environment: { color: entries[0].color, intensity: entries[0].intensity },
  };
}

const inputUrl = (value: string) => {
  const { path, type } = splitPathAnnotation(value);
  return viewUrl(path, type ?? 'input');
};

/** Null without WebGL. */
export function createCaptureRenderer(width: number, height: number): THREE.WebGLRenderer | null {
  try {
    const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true });
    renderer.setPixelRatio(1);
    renderer.setSize(width, height, false);
    renderer.autoClear = false;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    return renderer;
  } catch (error) {
    console.error('Error initializing Load3d:', error);
    return null;
  }
}

/** The three passes stock renders: the scene, its mask and its normals, as PNG data URLs. */
export async function captureViews(
  renderer: THREE.WebGLRenderer,
  camera: THREE.PerspectiveCamera | THREE.OrthographicCamera,
  model: StockModel | null,
  settings: SceneSettings,
): Promise<{ scene: string; mask: string; normal: string }> {
  const owned: Array<{ dispose: () => void }> = [];
  const scene = new THREE.Scene();
  const backdrop = new THREE.Scene();
  const plane = new THREE.Mesh(
    new THREE.PlaneGeometry(2, 2),
    new THREE.MeshBasicMaterial({ color: settings.backgroundColor, depthWrite: false, depthTest: false, side: THREE.DoubleSide }),
  );
  backdrop.add(plane);
  owned.push(plane.geometry, plane.material);

  const grid = new THREE.GridHelper(20, 20);
  grid.visible = settings.showGrid;
  scene.add(grid);
  owned.push(grid);
  const lights = LIGHTS.map(([share, position]) => {
    const intensity = settings.lightIntensity * share;
    const light = position ? new THREE.DirectionalLight(0xffffff, intensity) : new THREE.AmbientLight(0xffffff, intensity);
    if (position) light.position.set(...position);
    scene.add(light);
    return light;
  });
  if (model) scene.add(model.object);
  const materials = new Map<THREE.Mesh, THREE.Material | THREE.Material[]>();

  try {
    const size = renderer.getSize(new THREE.Vector2());
    let flatBackdrop = true;
    if (settings.backgroundImage) {
      const texture = await new THREE.TextureLoader().loadAsync(inputUrl(settings.backgroundImage)).catch(() => null);
      if (texture) {
        owned.push(texture);
        texture.colorSpace = THREE.SRGBColorSpace;
        if (settings.backgroundRenderMode === 'panorama') {
          texture.mapping = THREE.EquirectangularReflectionMapping;
          scene.background = texture;
          flatBackdrop = false;
        } else {
          const image = texture.image as { width: number; height: number };
          const ratio = (image.width / image.height) / (size.x / size.y);
          plane.scale.set(Math.max(ratio, 1), Math.max(1 / ratio, 1), 1);
          plane.material.color.set(0xffffff);
          plane.material.map = texture;
          plane.material.transparent = true;
        }
      }
    }

    const hdri = settings.hdri;
    if (hdri?.enabled && hdri.hdriPath) {
      const url = inputUrl(hdri.hdriPath);
      const loader = hdri.hdriPath.toLowerCase().includes('.exr') ? new EXRLoader() : new HDRLoader();
      const texture = await loader.loadAsync(url).catch(() => null);
      if (texture) {
        texture.mapping = THREE.EquirectangularReflectionMapping;
        const generator = new THREE.PMREMGenerator(renderer);
        const environment = generator.fromEquirectangular(texture);
        owned.push(texture, environment, generator);
        scene.environment = environment.texture;
        scene.environmentIntensity = hdri.intensity ?? 1;
        if (hdri.showAsBackground) scene.background = texture;
        renderer.toneMapping = THREE.ACESFilmicToneMapping;
        for (const light of lights) light.visible = false;
      }
    }

    if (model?.kind === 'splat') {
      // Splats draw only through Spark, and only once it has sorted them.
      const { SparkRenderer } = await import('@sparkjsdev/spark');
      const spark = new SparkRenderer({ renderer });
      scene.add(spark);
      owned.push(spark);
      await spark.update({ scene, camera });
      const deadline = performance.now() + 5000;
      while ((spark.sorting || spark.sortDirty) && performance.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 16));
      }
    }

    const pass = (draw: () => void) => {
      renderer.clear();
      draw();
      return renderer.domElement.toDataURL('image/png');
    };
    renderer.setClearColor(0x000000, 0);
    const sceneData = pass(() => {
      if (flatBackdrop) {
        const toneMapping = renderer.toneMapping;
        renderer.toneMapping = THREE.NoToneMapping;
        renderer.render(backdrop, new THREE.OrthographicCamera(-1, 1, 1, -1, -1, 1));
        renderer.toneMapping = toneMapping;
      }
      renderer.render(scene, camera);
    });
    const mask = pass(() => renderer.render(scene, camera));

    const normals = new THREE.MeshNormalMaterial({ side: THREE.DoubleSide });
    owned.push(normals);
    scene.traverse((child) => {
      if (!(child instanceof THREE.Mesh)) return;
      materials.set(child, child.material);
      child.material = normals;
    });
    grid.visible = false;
    renderer.setClearColor(0x000000, 1);
    const normal = pass(() => renderer.render(scene, camera));
    return { scene: sceneData, mask, normal };
  } finally {
    // The model disposes its own materials, so give them back first.
    for (const [mesh, material] of materials) mesh.material = material;
    for (const resource of owned) resource.dispose();
  }
}
