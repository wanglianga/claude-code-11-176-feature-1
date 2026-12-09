import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
} from 'react';
import type { Affine, Camera, LayerVis } from '../types';
import { applyAffine, invertAffine } from '../compare/align';
import { chooseLevel, TileStore, type TileRequest } from '../tile/store';

export interface DualReady {
  ready: boolean;
  oldMissing: number;
  newMissing: number;
  level: number;
}

export interface DualTileViewHandle {
  readiness: () => DualReady;
  redraw: () => void;
}

interface Props {
  store: TileStore;
  oldDrawingId: string;
  newDrawingId: string;
  /** 旧扫描件像素 -> 世界（竣工图）像素 */
  align: Affine;
  cam: Camera;
  /** 世界 x：左侧显示旧版，右侧显示竣工图 */
  dividerX: number;
  /** 分界线拖动中：允许更粗的祖先兜底，并预取目标级 */
  dragging: boolean;
  layers: LayerVis;
  onFrame?: () => void;
}

const BG = '#151a23';
const FRAME_LINE = 'rgba(255,255,255,0.18)';

const DualTileView = forwardRef<DualTileViewHandle, Props>(function DualTileView(
  { store, oldDrawingId, newDrawingId, align, cam, dividerX, dragging, layers, onFrame },
  ref,
) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const sizeRef = useRef({ w: 0, h: 0, dpr: 1 });
  const rafRef = useRef(0);
  const propsRef = useRef({ oldDrawingId, newDrawingId, align, cam, dividerX, dragging, layers });
  propsRef.current = { oldDrawingId, newDrawingId, align, cam, dividerX, dragging, layers };

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const { w, h, dpr } = sizeRef.current;
    if (w === 0 || h === 0) return;
    const p = propsRef.current;
    const { cam } = p;
    const newD = store.manifest.drawings.find((d) => d.id === p.newDrawingId);
    const oldD = store.manifest.drawings.find((d) => d.id === p.oldDrawingId);
    const ctx = canvas.getContext('2d');
    if (!newD || !oldD || !ctx) return;

    const levels = store.manifest.levels;
    const targetLevel = Math.min(levels - 1, Math.max(0, chooseLevel(cam.scale, levels)));
    // 拖动中相机可能在缩放：可为兜底再降一级
    const drawLevel = dragging ? Math.min(levels - 1, targetLevel + 1) : targetLevel;
    const wtDraw = store.manifest.tileSize * 2 ** drawLevel;
    const wtTarget = store.manifest.tileSize * 2 ** targetLevel;
    const x0 = cam.x - w / 2 / cam.scale;
    const x1 = cam.x + w / 2 / cam.scale;
    const y0 = cam.y - h / 2 / cam.scale;
    const y1 = cam.y + h / 2 / cam.scale;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = BG;
    ctx.fillRect(0, 0, w, h);

    const divSx = (p.dividerX - cam.x) * cam.scale + w / 2;
    const oldClip = Math.max(0, Math.min(w, divSx));

    // -------------------------------------------------------- 竣工图（右）
    {
      const cols = newD.layers[0].levels[drawLevel].cols;
      const rows = newD.layers[0].levels[drawLevel].rows;
      const tx0 = Math.max(0, Math.floor(x0 / wtDraw));
      const tx1 = Math.min(cols - 1, Math.floor(x1 / wtDraw));
      const ty0 = Math.max(0, Math.floor(y0 / wtDraw));
      const ty1 = Math.min(rows - 1, Math.floor(y1 / wtDraw));
      ctx.save();
      ctx.beginPath();
      ctx.rect(oldClip, 0, w - oldClip, h);
      ctx.clip();
      for (const layer of ['base', 'pipes'] as const) {
        if (!p.layers[layer]) continue;
        const fmt = newD.layers.find((l) => l.id === layer)!.format;
        for (let ty = ty0; ty <= ty1; ty++) {
          for (let tx = tx0; tx <= tx1; tx++) {
            const dx = (tx * wtDraw - cam.x) * cam.scale + w / 2;
            const dy = (ty * wtDraw - cam.y) * cam.scale + h / 2;
            const dw = wtDraw * cam.scale;
            const tile = store.cached({ drawingId: p.newDrawingId, layer, level: drawLevel, tx, ty, format: fmt });
            if (tile) {
              ctx.drawImage(tile.img, dx, dy, dw, dw);
            } else {
              if (drawLevel !== targetLevel) {
                // 拖动中：补请求目标级 + 祖先兜底
                store.get({ drawingId: p.newDrawingId, layer, level: targetLevel, tx: Math.floor(tx * (wtDraw / wtTarget)), ty: Math.floor(ty * (wtDraw / wtTarget)), format: fmt }, true).catch(() => undefined);
              }
              store.get({ drawingId: p.newDrawingId, layer, level: drawLevel, tx, ty, format: fmt }, true).catch(() => undefined);
              drawAncestorScreen(ctx, store, { drawingId: p.newDrawingId, layer, level: drawLevel, tx, ty, format: fmt }, dx, dy, dw, dw);
            }
          }
        }
      }
      ctx.restore();
    }

    // -------------------------------------------------------- 旧扫描件（左）
    if (oldClip > 0) {
      const inv = invertAffine(p.align);
      const corners = [
        applyAffine(inv, { x: x0, y: y0 }),
        applyAffine(inv, { x: x0, y: y1 }),
        applyAffine(inv, { x: cam.x + (oldClip - w / 2) / cam.scale, y: y0 }),
        applyAffine(inv, { x: cam.x + (oldClip - w / 2) / cam.scale, y: y1 }),
      ];
      const ox0 = Math.max(0, Math.min(...corners.map((c) => c.x)));
      const ox1 = Math.min(oldD.width, Math.max(...corners.map((c) => c.x)));
      const oy0 = Math.max(0, Math.min(...corners.map((c) => c.y)));
      const oy1 = Math.min(oldD.height, Math.max(...corners.map((c) => c.y)));
      if (ox1 > ox0 && oy1 > oy0) {
        const cols = oldD.layers[0].levels[drawLevel].cols;
        const rows = oldD.layers[0].levels[drawLevel].rows;
        const tx0 = Math.max(0, Math.floor(ox0 / wtDraw));
        const tx1 = Math.min(cols - 1, Math.floor(ox1 / wtDraw));
        const ty0 = Math.max(0, Math.floor(oy0 / wtDraw));
        const ty1 = Math.min(rows - 1, Math.floor(oy1 / wtDraw));
        // 合成“扫描仿射 + 相机仿射”，直接按旧像素坐标绘制
        const arrangement: Affine = [
          p.align[0] * cam.scale, p.align[1] * cam.scale, (p.align[2] - cam.x) * cam.scale + w / 2,
          p.align[3] * cam.scale, p.align[4] * cam.scale, (p.align[5] - cam.y) * cam.scale + h / 2,
        ];
        ctx.save();
        // 先在屏幕空间（dpr 单位）裁剪分界线左侧，再逐瓦片切到“扫描+相机”仿射
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.beginPath();
        ctx.rect(0, 0, oldClip, h);
        ctx.clip();
        for (const layer of ['base', 'pipes'] as const) {
          if (!p.layers[layer]) continue;
          const fmt = oldD.layers.find((l) => l.id === layer)!.format;
          for (let ty = ty0; ty <= ty1; ty++) {
            for (let tx = tx0; tx <= tx1; tx++) {
              const req: TileRequest = { drawingId: p.oldDrawingId, layer, level: drawLevel, tx, ty, format: fmt };
              const tile = store.cached(req);
              // 每块瓦片独立 save/setTransform/restore，避免变换状态在瓦片间互相影响
              ctx.save();
              // Canvas setTransform(a,b,c,d,e,f) 对应 x'=a*x+c*y+e；
              // 行主序 [A,B,C,D,E,F]（x'=A*x+B*y+C, y'=D*x+E*y+F）需交叉排列
              ctx.setTransform(
                dpr * arrangement[0], dpr * arrangement[3], dpr * arrangement[1],
                dpr * arrangement[4], dpr * arrangement[2], dpr * arrangement[5],
              );
              if (tile) {
                // 旧像素坐标下该瓦片尺寸 = wtDraw（旧像素≈世界像素）
                ctx.drawImage(tile.img, tx * wtDraw, ty * wtDraw, wtDraw, wtDraw);
              } else {
                if (drawLevel !== targetLevel) {
                  store.get({ drawingId: p.oldDrawingId, layer, level: targetLevel, tx: Math.floor(tx * (wtDraw / wtTarget)), ty: Math.floor(ty * (wtDraw / wtTarget)), format: fmt }, true).catch(() => undefined);
                }
                store.get(req, true).catch(() => undefined);
                drawAncestorScan(ctx, store, req, wtDraw);
              }
              ctx.restore();
            }
          }
        }
        ctx.restore();
      }
    }

    // 图框
    ctx.strokeStyle = FRAME_LINE;
    ctx.lineWidth = 2;
    ctx.strokeRect(
      -cam.x * cam.scale + w / 2, -cam.y * cam.scale + h / 2,
      store.manifest.width * cam.scale, store.manifest.height * cam.scale,
    );

    onFrame?.();
  }, [store, onFrame, dragging]);

  const schedule = useCallback(() => {
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      draw();
    });
  }, [draw]);

  useImperativeHandle(ref, () => ({
    readiness: () => {
      const p = propsRef.current;
      const { w, h } = sizeRef.current;
      const newD = store.manifest.drawings.find((d) => d.id === p.newDrawingId);
      const oldD = store.manifest.drawings.find((d) => d.id === p.oldDrawingId);
      if (!newD || !oldD) return { ready: false, oldMissing: 0, newMissing: 0, level: 0 };
      const levels = store.manifest.levels;
      const level = Math.min(levels - 1, Math.max(0, chooseLevel(p.cam.scale, levels)));
      const wt = store.manifest.tileSize * 2 ** level;
      const divSx = (p.dividerX - p.cam.x) * p.cam.scale + w / 2;
      const oldClip = Math.max(0, Math.min(w, divSx));
      const x0 = p.cam.x - w / 2 / p.cam.scale;
      const x1 = p.cam.x + w / 2 / p.cam.scale;
      const y0 = p.cam.y - h / 2 / p.cam.scale;
      const y1 = p.cam.y + h / 2 / p.cam.scale;
      let newMissing = 0;
      let oldMissing = 0;
      let tasks = 0;

      const nx0 = Math.max(0, Math.floor((p.cam.x + (oldClip - w / 2) / p.cam.scale) / wt));
      const nx1 = Math.min(newD.layers[0].levels[level].cols - 1, Math.floor(x1 / wt));
      const ny0 = Math.max(0, Math.floor(y0 / wt));
      const ny1 = Math.min(newD.layers[0].levels[level].rows - 1, Math.floor(y1 / wt));
      for (const layer of ['base', 'pipes'] as const) {
        if (!p.layers[layer]) continue;
        tasks++;
        const fmt = newD.layers.find((l) => l.id === layer)!.format;
        for (let ty = ny0; ty <= ny1; ty++)
          for (let tx = nx0; tx <= nx1; tx++)
            if (!store.cached({ drawingId: p.newDrawingId, layer, level, tx, ty, format: fmt })) newMissing++;
      }
      if (oldClip > 0) {
        const inv = invertAffine(p.align);
        const lw = p.cam.x + (oldClip - w / 2) / p.cam.scale;
        const cs = [
          applyAffine(inv, { x: x0, y: y0 }), applyAffine(inv, { x: lw, y: y0 }),
          applyAffine(inv, { x: x0, y: y1 }), applyAffine(inv, { x: lw, y: y1 }),
        ];
        const ox0 = Math.min(...cs.map((c) => c.x)), ox1 = Math.max(...cs.map((c) => c.x));
        const oy0 = Math.min(...cs.map((c) => c.y)), oy1 = Math.max(...cs.map((c) => c.y));
        const tx0 = Math.max(0, Math.floor(ox0 / wt));
        const tx1 = Math.min(oldD.layers[0].levels[level].cols - 1, Math.floor(ox1 / wt));
        const ty0 = Math.max(0, Math.floor(oy0 / wt));
        const ty1 = Math.min(oldD.layers[0].levels[level].rows - 1, Math.floor(oy1 / wt));
        for (const layer of ['base', 'pipes'] as const) {
          if (!p.layers[layer]) continue;
          const fmt = oldD.layers.find((l) => l.id === layer)!.format;
          for (let ty = ty0; ty <= ty1; ty++)
            for (let tx = tx0; tx <= tx1; tx++)
              if (!store.cached({ drawingId: p.oldDrawingId, layer, level, tx, ty, format: fmt })) oldMissing++;
        }
      }
      return { ready: tasks > 0 && newMissing === 0 && oldMissing === 0, oldMissing, newMissing, level };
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

  useEffect(() => {
    schedule();
  }, [cam, dividerX, dragging, layers, align, oldDrawingId, newDrawingId, schedule]);

  return (
    <div ref={wrapRef} className="tile-view-root">
      <canvas ref={canvasRef} />
    </div>
  );
});

function drawAncestorScreen(
  ctx: CanvasRenderingContext2D,
  store: TileStore,
  req: TileRequest,
  dstX: number, dstY: number, dstW: number, dstH: number,
): void {
  const ts = store.manifest.tileSize;
  for (let up = 1; up < 5; up++) {
    const al = req.level + up;
    if (al >= store.manifest.levels) return;
    const factor = 2 ** up;
    const ancestor = store.cached({ ...req, level: al, tx: Math.floor(req.tx / factor), ty: Math.floor(req.ty / factor) });
    if (!ancestor) continue;
    const subX = (req.tx % factor) * (ts / factor);
    const subY = (req.ty % factor) * (ts / factor);
    ctx.drawImage(ancestor.img, subX, subY, ts / factor, ts / factor, dstX, dstY, dstW, dstH);
    return;
  }
}

function drawAncestorScan(
  ctx: CanvasRenderingContext2D,
  store: TileStore,
  req: TileRequest,
  worldTile: number,
): void {
  const ts = store.manifest.tileSize;
  for (let up = 1; up < 5; up++) {
    const al = req.level + up;
    if (al >= store.manifest.levels) return;
    const factor = 2 ** up;
    const ancestor = store.cached({ ...req, level: al, tx: Math.floor(req.tx / factor), ty: Math.floor(req.ty / factor) });
    if (!ancestor) continue;
    const subX = (req.tx % factor) * (ts / factor);
    const subY = (req.ty % factor) * (ts / factor);
    ctx.drawImage(
      ancestor.img, subX, subY, ts / factor, ts / factor,
      req.tx * worldTile, req.ty * worldTile, worldTile, worldTile,
    );
    return;
  }
}

export default DualTileView;
