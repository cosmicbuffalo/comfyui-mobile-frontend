import * as THREE from 'three';
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MTLLoader } from 'three/examples/jsm/loaders/MTLLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { PLYLoader } from 'three/examples/jsm/loaders/PLYLoader.js';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { getImageUrl } from '@/api/client';
import { disposeObject, sidecarUrl } from './modelAssets';

export type UpDirection = 'original' | '-x' | '+x' | '-y' | '+y' | '-z' | '+z';
export type MaterialMode = 'original' | 'clay' | 'normal' | 'wireframe' | 'pointCloud';

export interface ModelConfig {
  upDirection?: UpDirection;
  materialMode?: MaterialMode;
  gizmo?: {
    position?: { x: number; y: number; z: number };
    rotation?: { x: number; y: number; z: number };
    scale?: { x: number; y: number; z: number };
  };
}

export interface StockModel {
  object: THREE.Object3D;
  kind: 'mesh' | 'pointCloud' | 'splat';
  bounds: () => THREE.Box3;
  dispose: () => void;
}

export function viewUrl(path: string, folder: string): string {
  const slash = path.lastIndexOf('/');
  return getImageUrl(path.slice(slash + 1), slash < 0 ? '' : path.slice(0, slash), folder);
}

const standardMaterial = (options: THREE.MeshStandardMaterialParameters = {}) =>
  new THREE.MeshStandardMaterial({ color: 0x808080, metalness: 0.1, roughness: 0.8, side: THREE.DoubleSide, ...options });

function isSplatPly(bytes: ArrayBuffer): boolean {
  const header = new TextDecoder().decode(bytes.slice(0, 65536)).split('end_header')[0];
  return !header.includes('format ascii') && ['scale_0', 'rot_0', 'f_dc_0'].every((name) => header.includes(name));
}

function plyObject(bytes: ArrayBuffer, mode: MaterialMode): THREE.Object3D {
  const geometry = new PLYLoader().parse(bytes);
  if (!geometry.hasAttribute('normal')) geometry.computeVertexNormals();
  const vertexColors = geometry.hasAttribute('color');
  if (mode !== 'pointCloud' && (geometry.index?.count ?? 0) > 0) {
    return new THREE.Mesh(geometry, vertexColors
      ? new THREE.MeshStandardMaterial({ vertexColors, metalness: 0, roughness: 0.5, side: THREE.DoubleSide })
      : standardMaterial());
  }
  geometry.computeBoundingSphere();
  const { center, radius } = geometry.boundingSphere!;
  geometry.translate(-center.x, -center.y, -center.z);
  if (radius > 0) geometry.scale(1 / radius, 1 / radius, 1 / radius);
  return new THREE.Points(geometry, new THREE.PointsMaterial({
    size: 0.005, sizeAttenuation: true, ...(vertexColors ? { vertexColors } : { color: 0xcccccc }),
  }));
}

/** The model as stock's viewer holds it: untouched by any fit, so its own transform is what stock reports. */
async function parseModel(path: string, folder: string, mode: MaterialMode): Promise<StockModel> {
  const extension = path.split('.').pop()?.toLowerCase() ?? '';
  const source = viewUrl(path, folder);
  const response = await fetch(source);
  if (!response.ok) throw new Error(`Failed to fetch model: ${response.status}`);
  const bytes = await response.arrayBuffer();

  // FBX and MTL textures arrive after parsing; a capture waits for them.
  const manager = new THREE.LoadingManager().setURLModifier((url) => sidecarUrl(source, url));
  let loading = false;
  const texturesDone = new Promise<void>((resolve) => { manager.onLoad = () => resolve(); });
  manager.onStart = () => { loading = true; };

  let object: THREE.Object3D;
  let kind: StockModel['kind'] = 'mesh';
  if (extension === 'glb' || extension === 'gltf') {
    object = (await new GLTFLoader(manager).parseAsync(bytes, '')).scene;
    object.traverse((child) => {
      if (child instanceof THREE.Mesh && !child.geometry.hasAttribute('normal')) child.geometry.computeVertexNormals();
    });
  } else if (extension === 'fbx') {
    object = new FBXLoader(manager).parse(bytes, '');
  } else if (extension === 'obj') {
    const loader = new OBJLoader(manager);
    let materials = false;
    if (mode === 'original') {
      const name = path.split('/').pop()!.replace(/\.obj$/i, '.mtl');
      const mtl = await fetch(sidecarUrl(source, name)).catch(() => null);
      if (mtl?.ok) {
        const creator = new MTLLoader(manager).parse(await mtl.text(), '');
        creator.preload();
        loader.setMaterials(creator);
        materials = true;
      }
    }
    object = loader.parse(new TextDecoder().decode(bytes));
    // Stock's OBJ loader has its own default material.
    if (!materials) {
      object.traverse((child) => {
        if (child instanceof THREE.Mesh) child.material = new THREE.MeshStandardMaterial({ color: 0xdcf1ff });
      });
    }
  } else if (extension === 'stl') {
    const geometry = new STLLoader().parse(bytes);
    geometry.computeVertexNormals();
    object = new THREE.Group().add(new THREE.Mesh(geometry, standardMaterial()));
  } else if (extension === 'splat' || extension === 'spz' || extension === 'ksplat' || (extension === 'ply' && isSplatPly(bytes))) {
    const { SplatMesh } = await import('@sparkjsdev/spark');
    // Version 4 SPZ files are already Y-up.
    const yUp = new TextDecoder().decode(bytes.slice(0, 4)) === 'NGSP';
    const splat = new SplatMesh({ fileBytes: bytes, fileName: path.split('/').pop() });
    await splat.initialized;
    if (!yUp) splat.quaternion.set(1, 0, 0, 0);
    object = new THREE.Group().add(splat);
    return {
      object,
      kind: 'splat',
      bounds: () => { splat.updateWorldMatrix(true, false); return splat.getBoundingBox(false).clone().applyMatrix4(splat.matrixWorld); },
      dispose: () => splat.dispose(),
    };
  } else if (extension === 'ply') {
    object = new THREE.Group().add(plyObject(bytes, mode));
    kind = 'pointCloud';
  } else {
    throw new Error(`Unsupported 3D model: ${extension}`);
  }
  if (loading) await texturesDone;
  return { object, kind, bounds: () => new THREE.Box3().setFromObject(object), dispose: () => disposeObject(object) };
}

/** Null when the file can't be read; stock then carries on with an empty scene. */
export async function loadStockModel(path: string, folder: string, mode: MaterialMode): Promise<StockModel | null> {
  try {
    return await parseModel(path, folder, mode);
  } catch (error) {
    console.error('Error loading model:', error);
    return null;
  }
}

/** The saved gizmo transform, up direction and material, applied after the camera has framed the model. */
export function applyModelConfig({ object, kind }: StockModel, config: ModelConfig | undefined) {
  const gizmo = config?.gizmo;
  if (gizmo && kind !== 'pointCloud') {
    const position = { x: 0, y: 0, z: 0, ...gizmo.position };
    const rotation = { x: 0, y: 0, z: 0, ...gizmo.rotation };
    const scale = { x: 1, y: 1, z: 1, ...gizmo.scale };
    const moved = [position.x, position.y, position.z, rotation.x, rotation.y, rotation.z].some((value) => value !== 0)
      || [scale.x, scale.y, scale.z].some((value) => value !== 1);
    if (moved) {
      object.position.set(position.x, position.y, position.z);
      object.rotation.set(rotation.x, rotation.y, rotation.z);
      object.scale.set(scale.x, scale.y, scale.z);
    }
  }
  const up = config?.upDirection;
  if (up === '-x') object.rotation.z = Math.PI / 2;
  else if (up === '+x') object.rotation.z = -Math.PI / 2;
  else if (up === '-y') object.rotation.x = Math.PI;
  else if (up === '-z') object.rotation.x = Math.PI / 2;
  else if (up === '+z') object.rotation.x = -Math.PI / 2;

  const mode = config?.materialMode;
  if (mode !== 'clay' && mode !== 'normal' && mode !== 'wireframe') return;
  const material = mode === 'clay' ? standardMaterial({ color: 0x888888, metalness: 0, roughness: 0.9 })
    : mode === 'normal' ? new THREE.MeshNormalMaterial({ side: THREE.DoubleSide })
      : new THREE.MeshBasicMaterial({ color: 0xffffff, wireframe: true });
  object.traverse((child) => {
    if (child instanceof THREE.Mesh) child.material = material;
  });
}
