import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
} from 'react';
import type { Camera, LayerVis } from '../types';
import { chooseLevel, TileStore, type TileRequest } from './store';

export interface TileViewHandle {
  /** 当前视口目标层级瓦片是否全部就绪（同步探测，供“可辨认”判定） */
  readiness: () => { ready: boolean; missing: number; level: number; total: number };
  redraw: () => void;
}

interface Props {
  store: TileStore;
  drawingId: string;
  camera: Camera;
  layers: LayerVis;
  priority: 'hi' | 'lo';
  onFrameEnd?: (now: number) => void;
  background?: string;
}

/**
 * 多尺度瓦片画布：
 * - 相机变化/瓦片 settle 时通过 rAF 重绘，不做空转循环
 * - 目标级未命中时绘制最近祖先瓦片，保证缩放平移过程画面始终连续
 */
const TileView = forwardRef<TileViewHandle, Props>(function TileView(
  { store, drawingId, camera, layers, priority, onFrameEnd, background = '#1f2430' },
  ref,
) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const sizeRef = useRef({ w: 0, h: 0, dpr: 1 });
  const rafRef = useRef(0);
  const propsRef = useRef({ drawingId, camera, layers, priority });
  propsRef.current = { drawingId, camera, layers, priority };

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;
    const { w, h, dpr } = sizeRef.current;
    if (w === 0 || h === 0) return;
    const { drawingId: did, camera: cam, layers: lv, priority: pri } = propsRef.current;
    const drawing = store.manifest.drawings.find((d) => d.id === did);
    const ctx = canvas.getContext('2d');
    if (!drawing || !ctx) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, w, h);

    const levelCount = store.manifest.levels;
    const level = chooseLevel(cam.scale, levelCount);
    const layerInfo = Object.fromEntries(drawing.layers.map((l) => [l.id, l]));
    const worldTile = store.manifest.tileSize * 2 ** level;
    const halfW = w / 2;
    const halfH = h / 2;

    for (const layer of ['base', 'pipes'] as const) {
      if (!lv[layer]) continue;
      const fmt = layerInfo[layer].format;
      const cols = layerInfo[layer].levels[level].cols;
      const rows = layerInfo[layer].levels[level].rows;
      const tx0 = Math.max(0, Math.floor((cam.x - halfW / cam.scale) / worldTile));
      const tx1 = Math.min(cols - 1, Math.floor((cam.x + halfW / cam.scale) / worldTile));
      const ty0 = Math.max(0, Math.floor((cam.y - halfH / cam.scale) / worldTile));
      const ty1 = Math.min(rows - 1, Math.floor((cam.y + halfH / cam.scale) / worldTile));

      for (let ty = ty0; ty <= ty1; ty++) {
        for (let tx = tx0; tx <= tx1; tx++) {
          const req: TileRequest = { drawingId: did, layer, level, tx, ty, format: fmt };
          const tile = store.cached(req);
          const dstX = (tx * worldTile - cam.x) * cam.scale + halfW;
          const dstY = (ty * worldTile - cam.y) * cam.scale + halfH;
          const dstW = worldTile * cam.scale;
          const dstH = worldTile * cam.scale;
          if (tile) {
            ctx.drawImage(tile.img, dstX, dstY, dstW, dstH);
          } else {
            store.get(req, pri === 'hi').catch(() => undefined);
            drawAncestor(ctx, store, req, dstX, dstY, dstW, dstH, levelCount);
          }
        }
      }
    }

    // 图框外区域提示
    ctx.strokeStyle = 'rgba(255,255,255,0.18)';
    ctx.lineWidth = 2;
    ctx.strokeRect(
      -cam.x * cam.scale + halfW,
      -cam.y * cam.scale + halfH,
      store.manifest.width * cam.scale,
      store.manifest.height * cam.scale,
    );
    onFrameEnd?.(performance.now());
  }, [store, background, onFrameEnd]);

  const drawAncestor = (
    ctx: CanvasRenderingContext2D,
    s: TileStore,
    req: TileRequest,
    dstX: number, dstY: number, dstW: number, dstH: number,
    levelCount: number,
  ) => {
    for (let up = 1; up < levelCount; up++) {
      const al = req.level + up;
      if (al >= levelCount) break;
      const factor = 2 ** up;
      const atx = Math.floor(req.tx / factor);
      const aty = Math.floor(req.ty / factor);
      const ancestor = s.cached({ ...req, level: al, tx: atx, ty: aty });
      if (!ancestor) continue;
      const ts = s.manifest.tileSize;
      const subX = (req.tx % factor) * (ts / factor);
      const subY = (req.ty % factor) * (ts / factor);
      ctx.drawImage(
        ancestor.img, subX, subY, ts / factor, ts / factor,
        dstX, dstY, dstW, dstH,
      );
      return;
    }
  };

  // 必须在 draw 之后声明；cleanup 取消帧时同步清零 id，避免 StrictMode
  // 双挂载后残留非零 id 导致后续 schedule 全部被跳过
  const schedule = useCallback(() => {
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      draw();
    });
  }, [draw]);

  useImperativeHandle(ref, () => ({
    readiness: () => {
      const { drawingId: did, camera: cam, layers: lv } = propsRef.current;
      const drawing = store.manifest.drawings.find((d) => d.id === did);
      if (!drawing) return { ready: false, missing: 0, level: 0, total: 0 };
      const level = chooseLevel(cam.scale, store.manifest.levels);
      const worldTile = store.manifest.tileSize * 2 ** level;
      const { w, h } = sizeRef.current;
      let total = 0;
      let missing = 0;
      for (const layer of ['base', 'pipes'] as const) {
        if (!lv[layer]) continue;
        const info = drawing.layers.find((l) => l.id === layer)!;
        const fmt = info.format;
        const tx0 = Math.max(0, Math.floor((cam.x - w / 2 / cam.scale) / worldTile));
        const tx1 = Math.min(info.levels[level].cols - 1, Math.floor((cam.x + w / 2 / cam.scale) / worldTile));
        const ty0 = Math.max(0, Math.floor((cam.y - h / 2 / cam.scale) / worldTile));
        const ty1 = Math.min(info.levels[level].rows - 1, Math.floor((cam.y + h / 2 / cam.scale) / worldTile));
        for (let ty = ty0; ty <= ty1; ty++) {
          for (let tx = tx0; tx <= tx1; tx++) {
            total++;
            if (!store.cached({ drawingId: did, layer, level, tx, ty, format: fmt })) missing++;
          }
        }
      }
      return { ready: missing === 0 && total > 0, missing, level, total };
    },
    redraw: schedule,
  }), [store, schedule]);

  useEffect(() => {
    const wrap = wrapRef.current!;
    const canvas = canvasRef.current!;
    const ro = new ResizeObserver(() => {
      const rect = wrap.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      sizeRef.current = { w: rect.width, h: rect.height, dpr };
      canvas.width = Math.round(rect.width * dpr);
      canvas.height = Math.round(rect.height * dpr);
      canvas.style.width = `${rect.width}px`;
      canvas.style.height = `${rect.height}px`;
      schedule();
    });
    ro.observe(wrap);
    const off = store.onSettle(schedule);
    return () => {
      ro.disconnect();
      off();
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
    };
  }, [store, schedule]);

  useEffect(() => { schedule(); }, [drawingId, camera, layers, schedule]);

  return (
    <div ref={wrapRef} className="tile-view-root">
      <canvas ref={canvasRef} />
    </div>
  );
});

export default TileView;
