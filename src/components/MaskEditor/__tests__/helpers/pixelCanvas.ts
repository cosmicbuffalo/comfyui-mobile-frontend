import { vi } from 'vitest';

type Matrix = [number, number, number, number, number, number];
const identity = (): Matrix => [1, 0, 0, 1, 0, 0];
function multiply(m: Matrix, n: Matrix): Matrix {
  return [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
}
function color(value: string): number[] {
  if (value.startsWith('#')) return [1, 3, 5].map((i) => parseInt(value.slice(i, i + 2), 16)).concat(255);
  const values = value.match(/[\d.]+/g)?.map(Number) ?? [0, 0, 0];
  return [...values.slice(0, 3), (values[3] ?? 1) * 255];
}

/** Deterministic nearest-neighbor RGBA canvas for engine tests (not a browser rasterizer). */
export function installPixelCanvas() {
  const create = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
    if (tag !== 'canvas') return create(tag);
    const canvas = create('canvas');
    let data = new Uint8ClampedArray(0), matrix = identity();
    let alpha = 1, operation = 'source-over', fillStyle = '#000000';
    let ellipse: number[] | null = null;
    const stack: Array<{ alpha: number; operation: string; fillStyle: string; matrix: Matrix }> = [];
    const ensure = () => { if (data.length !== canvas.width * canvas.height * 4) data = new Uint8ClampedArray(canvas.width * canvas.height * 4); };
    const raster = (sample: (x: number, y: number) => number[] | undefined) => {
      ensure();
      const [a, b, c, d, e, f] = matrix, det = a * d - b * c;
      if (!det) return;
      for (let y = 0; y < canvas.height; y++) for (let x = 0; x < canvas.width; x++) {
        const px = x + 0.5 - e, py = y + 0.5 - f;
        const src = sample((d * px - c * py) / det, (-b * px + a * py) / det);
        if (!src) continue;
        const i = (y * canvas.width + x) * 4, sa = src[3] / 255 * alpha, da = data[i + 3] / 255;
        if (operation === 'destination-out') { data[i + 3] *= 1 - sa; continue; }
        const out = sa + da * (1 - sa);
        for (let ch = 0; ch < 3; ch++) {
          const s = src[ch] / 255, dst = data[i + ch] / 255;
          const blend = operation === 'multiply' ? s * dst : operation === 'screen' ? s + dst - s * dst : s;
          data[i + ch] = out ? ((1 - da) * s * sa + da * sa * blend + da * (1 - sa) * dst) / out * 255 : 0;
        }
        data[i + 3] = out * 255;
      }
    };
    const ctx = {
      canvas, imageSmoothingEnabled: false,
      get fillStyle() { return fillStyle; }, set fillStyle(v: string) { fillStyle = v; },
      get globalAlpha() { return alpha; }, set globalAlpha(v: number) { alpha = v; },
      get globalCompositeOperation() { return operation; }, set globalCompositeOperation(v: string) { operation = v; },
      save() { stack.push({ alpha, operation, fillStyle, matrix: [...matrix] }); },
      restore() { ({ alpha, operation, fillStyle, matrix } = stack.pop()!); },
      setTransform(...m: Matrix) { matrix = m; },
      translate(x: number, y: number) { matrix = multiply(matrix, [1, 0, 0, 1, x, y]); },
      scale(x: number, y: number) { matrix = multiply(matrix, [x, 0, 0, y, 0, 0]); },
      rotate(angle: number) { matrix = multiply(matrix, [Math.cos(angle), Math.sin(angle), -Math.sin(angle), Math.cos(angle), 0, 0]); },
      clearRect() { ensure(); data.fill(0); },
      createImageData(w: number, h: number) { return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h } as ImageData; },
      getImageData() { ensure(); return { data: data.slice(), width: canvas.width, height: canvas.height } as ImageData; },
      putImageData(image: ImageData) { ensure(); data.set(image.data); },
      fillRect(x: number, y: number, w: number, h: number) { raster((px, py) => px >= x && px < x + w && py >= y && py < y + h ? color(fillStyle) : undefined); },
      beginPath() { ellipse = null; },
      ellipse(x: number, y: number, rx: number, ry: number) { ellipse = [x, y, rx, ry]; },
      fill() { if (ellipse) { const [x, y, rx, ry] = ellipse; raster((px, py) => ((px - x) / rx) ** 2 + ((py - y) / ry) ** 2 <= 1 ? color(fillStyle) : undefined); } },
      drawImage(source: HTMLCanvasElement, dx = 0, dy = 0, dw = source.width, dh = source.height) {
        const src = source.getContext('2d')!.getImageData(0, 0, source.width, source.height).data;
        raster((x, y) => {
          const sx = Math.floor((x - dx) * source.width / dw), sy = Math.floor((y - dy) * source.height / dh);
          if (x < dx || y < dy || x >= dx + dw || y >= dy + dh || sx >= source.width || sy >= source.height) return undefined;
          return Array.from(src.slice((sy * source.width + sx) * 4, (sy * source.width + sx) * 4 + 4));
        });
      },
    };
    vi.spyOn(canvas, 'getContext').mockImplementation((() => ctx) as unknown as typeof canvas.getContext);
    vi.spyOn(canvas, 'toBlob').mockImplementation((callback) => { ensure(); callback(new Blob([data.slice()], { type: 'image/png' })); });
    vi.spyOn(canvas, 'toDataURL').mockImplementation(() => { ensure(); let raw = ''; for (let i = 0; i < data.length; i += 32768) raw += String.fromCharCode(...data.slice(i, i + 32768)); return `data:image/png;base64,${btoa(raw)}`; });
    return canvas;
  }) as typeof document.createElement);
}

export function pixelCanvas(pixel: number[], width = 1, height = 1): HTMLCanvasElement {
  const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height;
  const ctx = canvas.getContext('2d')!, data = ctx.getImageData(0, 0, width, height);
  for (let i = 0; i < data.data.length; i += 4) data.data.set(pixel, i);
  ctx.putImageData(data, 0, 0);
  return canvas;
}
export const pixels = (canvas: HTMLCanvasElement) => Array.from(canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data);
