import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

type Point = { x: number; y: number; z: number };

export interface CameraState {
  position: Point;
  target: Point;
  zoom: number;
  cameraType: 'perspective' | 'orthographic';
  quaternion?: { x: number; y: number; z: number; w: number };
  useCustomUp?: boolean;
  customUp?: Point;
  fov?: number;
  aspect?: number;
  near?: number;
  far?: number;
  frustum?: { left: number; right: number; top: number; bottom: number };
}

/**
 * Stock's 3D viewport cameras without a canvas. The state stock sends is read
 * back from three's objects after OrbitControls has had its say, so the same
 * operations run here in the same order.
 */
export class StockCameras {
  private readonly perspective = new THREE.PerspectiveCamera(35, 1, 0.01, 10000);
  private readonly orthographic = new THREE.OrthographicCamera(-5, 5, 5, -5, 0.01, 10000);
  private readonly controls: OrbitControls;
  private customUp: THREE.Vector3 | null = null;
  private usingCustomUp = false;
  private readonly aspect: number;
  active: THREE.PerspectiveCamera | THREE.OrthographicCamera = this.perspective;

  constructor(aspect: number) {
    this.aspect = aspect;
    this.home();
    this.controls = new OrbitControls(this.perspective);
    this.controls.enableDamping = true;
    this.resize();
    this.controls.update();
  }

  private get type() {
    return this.active === this.perspective ? 'perspective' : 'orthographic';
  }

  private home() {
    for (const camera of [this.perspective, this.orthographic]) {
      camera.position.set(10, 10, 10);
      camera.lookAt(0, 0, 0);
      camera.updateProjectionMatrix();
    }
  }

  /** What loading a viewer's first model does before reading the file. */
  reset() {
    this.home();
    this.controls.target.set(0, 0, 0);
    this.controls.update();
  }

  resize() {
    if (this.active === this.perspective) {
      this.perspective.aspect = this.aspect;
    } else {
      Object.assign(this.orthographic, { left: -5 * this.aspect, right: 5 * this.aspect, top: 5, bottom: -5 });
    }
    this.active.updateProjectionMatrix();
  }

  toggle(type: CameraState['cameraType']) {
    if (type !== this.type) {
      const from = this.active;
      const target = this.controls.target.clone();
      const to = type === 'perspective' ? this.perspective : this.orthographic;
      to.position.copy(from.position);
      to.rotation.copy(from.rotation);
      to.up.copy(from.up);
      to.zoom = from.zoom;
      to.updateProjectionMatrix();
      this.active = to;
      this.controls.object = to;
      this.controls.target.copy(target);
    }
    this.controls.update();
    this.resize();
  }

  setFov(fov: number) {
    if (this.active !== this.perspective) return;
    this.perspective.fov = fov;
    this.perspective.updateProjectionMatrix();
  }

  setState(state: CameraState) {
    if (state.cameraType !== this.type) this.toggle(state.cameraType);
    this.active.position.copy(state.position);
    this.controls.target.copy(state.target);
    if (state.fov !== undefined && this.active === this.perspective) this.perspective.fov = state.fov;
    this.active.zoom = state.zoom;
    this.active.updateProjectionMatrix();
    const up = incomingUp(state);
    if (up) {
      this.customUp = up;
      this.usingCustomUp = state.useCustomUp === true;
      this.active.up.copy(this.usingCustomUp ? up : new THREE.Vector3(0, 1, 0));
    } else if (this.customUp) {
      this.customUp = null;
      this.usingCustomUp = false;
      this.active.up.set(0, 1, 0);
    }
    this.controls.update();
    this.controls.update();
  }

  /** Frames a model that has no saved camera. */
  frame(size: THREE.Vector3, center: THREE.Vector3) {
    const largest = Math.max(size.x, size.y, size.z);
    const distance = Math.max(size.x, size.z) * 2;
    for (const camera of [this.perspective, this.orthographic]) {
      camera.position.set(center.x + distance, center.y + largest, center.z + distance);
    }
    if (this.active === this.orthographic) {
      Object.assign(this.orthographic, {
        left: -largest * this.perspective.aspect, right: largest * this.perspective.aspect, top: largest, bottom: -largest,
      });
    }
    this.active.lookAt(center);
    this.active.updateProjectionMatrix();
    this.controls.target.copy(center);
    this.controls.update();
  }

  state(): CameraState {
    const { position, quaternion: { x, y, z, w }, zoom, near, far } = this.active;
    const { target } = this.controls;
    const { left, right, top, bottom } = this.orthographic;
    const up = this.customUp;
    return {
      position: { x: position.x, y: position.y, z: position.z },
      target: { x: target.x, y: target.y, z: target.z },
      zoom,
      cameraType: this.type,
      quaternion: { x, y, z, w },
      ...(up && { useCustomUp: this.usingCustomUp, customUp: { x: up.x, y: up.y, z: up.z } }),
      fov: this.perspective.fov,
      aspect: this.perspective.aspect,
      near,
      far,
      frustum: { left, right, top, bottom },
    };
  }

  get fov() {
    return this.perspective.fov;
  }
}

function incomingUp(state: CameraState): THREE.Vector3 | null {
  if (state.useCustomUp === undefined) return null;
  const stored = state.customUp && new THREE.Vector3().copy(state.customUp);
  if (stored && stored.lengthSq() > 0) return stored;
  if (!state.useCustomUp || !state.quaternion) return null;
  const rotation = new THREE.Quaternion().copy(state.quaternion);
  if (rotation.lengthSq() === 0) rotation.identity();
  return new THREE.Vector3(0, 1, 0).applyQuaternion(rotation);
}
