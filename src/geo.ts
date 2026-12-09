import type { Camera } from './types';

export const MIN_SCALE = 1 / 128;
export const MAX_SCALE = 4;

export function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

export function clampCamera(cam: Camera, worldW: number, worldH: number, viewW: number, viewH: number): Camera {
  const halfW = viewW / 2 / cam.scale;
  const halfH = viewH / 2 / cam.scale;
  return {
    scale: cam.scale,
    x: clamp(cam.x, halfW, Math.max(halfW, worldW - halfW)),
    y: clamp(cam.y, halfH, Math.max(halfH, worldH - halfH)),
  };
}

export function screenToWorld(cam: Camera, sx: number, sy: number, viewW: number, viewH: number) {
  return {
    x: cam.x + (sx - viewW / 2) / cam.scale,
    y: cam.y + (sy - viewH / 2) / cam.scale,
  };
}

export function viewBounds(cam: Camera, viewW: number, viewH: number) {
  return {
    x0: cam.x - viewW / 2 / cam.scale,
    x1: cam.x + viewW / 2 / cam.scale,
    y0: cam.y - viewH / 2 / cam.scale,
    y1: cam.y + viewH / 2 / cam.scale,
  };
}

export function zoomAt(cam: Camera, factor: number, sx: number, sy: number, viewW: number, viewH: number): Camera {
  const before = screenToWorld(cam, sx, sy, viewW, viewH);
  const scale = clamp(cam.scale * factor, MIN_SCALE, MAX_SCALE);
  // 保持光标下的世界点不动
  const x = before.x - (sx - viewW / 2) / scale;
  const y = before.y - (sy - viewH / 2) / scale;
  return { x, y, scale };
}
