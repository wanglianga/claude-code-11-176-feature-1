import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type {
  Camera,
  Confirmation,
  DetailAnchor,
  LayerVis,
  Manifest,
  Valve,
} from './types';
import { TileStore } from './tile/store';
import TileView, { type TileViewHandle } from './tile/TileView';
import CompareWorkspace from './compare/CompareWorkspace';
import {
  clamp,
  clampCamera,
  MAX_SCALE,
  MIN_SCALE,
  screenToWorld,
  zoomAt,
} from './geo';
import { metrics } from './metrics';

const BOTH: LayerVis = { base: true, pipes: true };
const DETAIL_DEFAULT_SCALE = 1.2;

interface Readiness {
  ready: boolean;
  missing: number;
  level: number;
  total: number;
}

// 供 Playwright 演练与页面自检使用的调试句柄
interface AtlasApi {
  getState: () => unknown;
  markPhase: (name: string) => void;
  getFrameP95: (panel: 'overview' | 'detail', since: number) => unknown;
  getBurstP95: (panel: 'overview' | 'detail') => unknown;
  getLastBurstP95: (panel: 'overview' | 'detail') => number;
  beginBurst: () => void;
  endBurst: () => void;
  getPhaseResources: (phase: string) => unknown;
  getStoreStats: () => unknown;
  getInflight: () => number;
  getResourceEntries: () => unknown;
  /** 同步读取当前局部窗就绪情况（不经 React 状态节流，供细粒度探测） */
  getReadiness: () => { ready: boolean; missing: number; level: number; total: number };
  resetMetrics: () => void;
  anchorValve: (drawingId: string, valveId: string) => void;
  anchorCenter: () => void;
  setFollow: (on: boolean) => void;
  setDetailLayers: (l: LayerVis) => void;
  confirm: (valveId: string) => void;
  switchDrawing: (id: string) => void;
  /** 在页面内以 rAF 节奏派发真实 wheel/pointer 事件，驱动总览连续缩放平移 */
  startOverviewDrive: (durationMs: number) => void;
  /** 清空瓦片解码缓存，制造冷启动（未到齐）窗口 */
  clearTileCache: () => void;
  /** 设置 cache-bust 令牌，强制后续瓦片走网络（绕过浏览器内存缓存） */
  setCacheBust: (token: string) => void;
}

declare global {
  interface Window { __atlas?: AtlasApi }
}

export default function App() {
  const [manifest, setManifest] = useState<Manifest | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [compareOpen, setCompareOpen] = useState(false);
  const storeRef = useRef<TileStore | null>(null);
  const [, forceStore] = useState(0);

  useEffect(() => {
    fetch('/tiles/manifest.json')
      .then((r) => {
        if (!r.ok) throw new Error(`manifest ${r.status}`);
        return r.json() as Promise<Manifest>;
      })
      .then((m) => {
        storeRef.current = new TileStore(m);
        setManifest(m);
        forceStore((n) => n + 1);
      })
      .catch((e) => setLoadError(String(e)));
  }, []);

  if (loadError) {
    return <div className="app" style={{ padding: 24 }}>图纸清单加载失败：{loadError}</div>;
  }
  if (!manifest || !storeRef.current) {
    return <div className="app" style={{ padding: 24 }}>正在装载图册清单…</div>;
  }
  if (compareOpen && manifest.compare) {
    return <CompareWorkspace manifest={manifest} store={storeRef.current} onExit={() => setCompareOpen(false)} />;
  }
  return (
    <>
      <Atlas
        manifest={manifest}
        store={storeRef.current}
        hasCompare={!!manifest.compare}
        onOpenCompare={() => setCompareOpen(true)}
      />
    </>
  );
}

function Atlas({ manifest, store, hasCompare, onOpenCompare }: {
  manifest: Manifest;
  store: TileStore;
  hasCompare: boolean;
  onOpenCompare: () => void;
}) {
  const first = manifest.drawings[0];
  const [overviewDrawingId, setOverviewDrawingId] = useState(first.id);
  const [overviewCam, setOverviewCam] = useState<Camera>(() => initialCamera(manifest));
  const [overviewLayers, setOverviewLayers] = useState<LayerVis>(BOTH);
  const [overviewSize, setOverviewSize] = useState({ w: 600, h: 680 });

  // 局部窗锚点：fixed=true 时与总览图纸/位置完全脱钩
  const [anchor, setAnchor] = useState<DetailAnchor | null>(null);
  const [follow, setFollow] = useState(false);
  const [detailLayers, setDetailLayers] = useState<LayerVis>(BOTH);
  const [detailScale, setDetailScale] = useState(DETAIL_DEFAULT_SCALE);
  const [records, setRecords] = useState<Confirmation[]>([]);
  const [readiness, setReadiness] = useState<Readiness>({ ready: false, missing: 0, level: 0, total: 0 });
  const [latencyMs, setLatencyMs] = useState<number | null>(null);
  const [phaseLabel, setPhaseLabel] = useState('manual');
  const [liveP95, setLiveP95] = useState({ overview: 0, detail: 0 });

  const detailViewRef = useRef<TileViewHandle>(null);
  const detailWrapRef = useRef<HTMLDivElement>(null);
  const detailSizeRef = useRef({ w: 407, h: 200 });
  const waitingRef = useRef(false);
  const readinessRef = useRef(readiness);
  readinessRef.current = readiness;

  // 局部画布真实尺寸（取景计算依赖）
  useEffect(() => {
    const el = detailWrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) detailSizeRef.current = { w: r.width, h: r.height };
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [!!anchor]);

  const overviewDrawing = manifest.drawings.find((d) => d.id === overviewDrawingId)!;
  const anchorDrawing = anchor ? manifest.drawings.find((d) => d.id === anchor.drawingId)! : null;

  // ------------------------------------------------------------- 选择/锚定
  const anchorAt = useCallback((drawingId: string, x: number, y: number, targetValveId: string | null) => {
    waitingRef.current = true;
    setLatencyMs(null);
    // 新锚点立即锁定确认：在目标级瓦片到齐前，绝不能沿用上一轮的 ready 状态
    setReadiness({ ready: false, missing: 0, level: 0, total: 0 });
    const d = manifest.drawings.find((z) => z.id === drawingId);
    const v = targetValveId ? d?.valves.find((z) => z.id === targetValveId) : null;
    // 按“阀体+阀号标签”包围框取景，保证阀号在局部窗内可实际辨认；自由位置用 1.2×
    const framing = v
      ? fitFraming(v, detailSizeRef.current.w, detailSizeRef.current.h)
      : { cx: x, cy: y, scale: DETAIL_DEFAULT_SCALE };
    setAnchor({
      drawingId,
      x: framing.cx,
      y: framing.cy,
      targetValveId,
      fixed: !follow,
      anchoredAt: performance.now(),
    });
    setDetailScale(framing.scale);
    // 新锚点优先：总览让出连接，清掉仍在排队的其他图纸瓦片
    store.holdLowPriority();
    store.cancelQueued((r) => r.drawingId !== drawingId);
  }, [follow, store, manifest.drawings]);

  const anchorValve = useCallback((drawingId: string, valveId: string) => {
    const d = manifest.drawings.find((x) => x.id === drawingId);
    const v = d?.valves.find((x) => x.id === valveId);
    if (d && v) anchorAt(drawingId, v.x, v.y, v.id);
  }, [manifest.drawings, anchorAt]);

  // 点击总览阀位：任何模式下都把该阀送局部窗；
  // “固定/跟随”的区别只体现在总览换图时局部窗是否自动跟过去
  const selectValve = useCallback((drawingId: string, v: Valve) => {
    anchorAt(drawingId, v.x, v.y, v.id);
  }, [anchorAt]);

  const fixCenter = useCallback(() => {
    setFollow(false);
    anchorAt(overviewDrawingId, overviewCam.x, overviewCam.y, null);
  }, [anchorAt, overviewDrawingId, overviewCam.x, overviewCam.y]);

  const followCurrent = useCallback(() => {
    // 用户明确要求局部跟随到总览当前图
    setFollow(true);
    const v = nearestValve(overviewDrawing, overviewCam.x, overviewCam.y, 260);
    anchorAt(overviewDrawingId, v ? v.x : overviewCam.x, v ? v.y : overviewCam.y, v?.id ?? null);
  }, [anchorAt, overviewDrawing, overviewDrawingId, overviewCam.x, overviewCam.y]);

  const switchDrawing = useCallback((id: string) => {
    if (id === overviewDrawingId) return;
    setOverviewDrawingId(id);
    store.cancelQueued((r) => r.drawingId !== id);
    if (follow) {
      const d = manifest.drawings.find((x) => x.id === id)!;
      const v = d.valves[0];
      anchorAt(id, v.x, v.y, v.id);
    }
  }, [follow, manifest.drawings, overviewDrawingId, store, anchorAt]);

  // ------------------------------------------------------------- 就绪/耗时探测（100ms 轮询，不占 rAF）
  useEffect(() => {
    if (!anchor) {
      setReadiness({ ready: false, missing: 0, level: 0, total: 0 });
      return;
    }
    const timer = window.setInterval(() => {
      const r = detailViewRef.current?.readiness();
      if (!r) return;
      if (r.ready && waitingRef.current) {
        waitingRef.current = false;
        setLatencyMs(performance.now() - anchor.anchoredAt);
      }
      const prev = readinessRef.current;
      if (prev.ready !== r.ready || prev.missing !== r.missing || prev.level !== r.level || prev.total !== r.total) {
        setReadiness(r);
      }
    }, 50);
    return () => window.clearInterval(timer);
  }, [anchor]);

  // HUD 帧 p95：直接显示最近一次连续交互窗口结果（与演练同口径），空闲不产生失真数值
  useEffect(() => {
    const t = window.setInterval(() => {
      setLiveP95({
        overview: metrics.getLastBurstP95('overview'),
        detail: metrics.getLastBurstP95('detail'),
      });
    }, 300);
    return () => window.clearInterval(t);
  }, []);

  // ------------------------------------------------------------- 确认
  const [confirmValveId, setConfirmValveId] = useState('');
  useEffect(() => {
    setConfirmValveId(anchor?.targetValveId ?? '');
  }, [anchor]);

  const confirmValve = useCallback((override?: string) => {
    if (!anchor || !anchorDrawing) return;
    const valveId = override ?? confirmValveId;
    if (!valveId || !readinessRef.current.ready) return;
    const rec: Confirmation = {
      id: `C${String(records.length + 1).padStart(3, '0')}`,
      at: Date.now(),
      phase: phaseLabel,
      drawingId: anchor.drawingId,
      drawingTitle: anchorDrawing.title,
      valveId,
      mode: follow ? 'follow' : 'fixed',
      layers: { ...detailLayers },
      scale: detailScale,
      worldX: Math.round(anchor.x),
      worldY: Math.round(anchor.y),
      latencyMs: latencyMs ?? Math.round(performance.now() - anchor.anchoredAt),
    };
    setRecords((rs) => [...rs, rec]);
  }, [anchor, anchorDrawing, confirmValveId, records.length, follow, detailLayers, detailScale, latencyMs, phaseLabel]);

  // ------------------------------------------------------------- 调试/演练 API
  useEffect(() => {
    window.__atlas = {
      getState: () => ({
        overviewDrawingId,
        overviewCamera: overviewCam,
        overviewLayers,
        anchor,
        follow,
        detailLayers,
        detailScale,
        readiness,
        latencyMs,
        phaseLabel,
        records,
        storeStats: store.stats,
      }),
      markPhase: (name: string) => {
        metrics.markPhase(name);
        setPhaseLabel(name);
      },
      getFrameP95: (panel, since) => metrics.frameIntervalP95(panel, since),
      getBurstP95: (panel) => metrics.burstIntervalP95(panel),
      getLastBurstP95: (panel) => metrics.getLastBurstP95(panel),
      beginBurst: () => metrics.beginBurst(),
      endBurst: () => metrics.endBurst(),
      getPhaseResources: (phase) => metrics.resourcesInPhase(phase),
      getStoreStats: () => ({ ...store.stats, cacheEntries: store.cache.size }),
      getInflight: () => store.inflightCount,
      getResourceEntries: () => metrics.snapshot(),
      getReadiness: () =>
        detailViewRef.current?.readiness() ?? { ready: false, missing: 0, level: 0, total: 0 },
      resetMetrics: () => metrics.reset(),
      anchorValve,
      anchorCenter: fixCenter,
      setFollow: (on: boolean) => {
        if (on) followCurrent();
        else setFollow(false);
      },
      setDetailLayers,
      confirm: (valveId: string) => confirmValve(valveId),
      switchDrawing,
      startOverviewDrive: (durationMs: number) => {
        const el = document.querySelector('.overview-col .tile-wrap') as HTMLElement | null;
        if (!el) return;
        metrics.beginBurst();
        const rect = el.getBoundingClientRect();
        let i = 0;
        let dragging = false;
        let dragLeft = 0;
        let lastX = rect.left + 300;
        let lastY = rect.top + 320;
        const t0 = performance.now();
        const fire = (type: string, x: number, y: number) => {
          el.dispatchEvent(new PointerEvent(type, {
            clientX: x, clientY: y, bubbles: true, cancelable: true,
            pointerId: 1, pointerType: 'mouse', button: 0, buttons: dragging ? 1 : 0,
          }));
        };
        const tick = () => {
          const state = window.__atlas?.getState() as { overviewCamera?: Camera } | undefined;
          const scale = state?.overviewCamera?.scale ?? 0.2;
          // 在 0.08×–0.6× 区间往复缩放，避免顶到极限后画面不再变化
          const dy = scale > 0.6 ? 100 : scale < 0.08 ? -100 : i % 2 === 0 ? -100 : 100;
          if (i % 12 === 0 && !dragging) {
            dragging = true;
            dragLeft = 6;
            lastX = rect.left + 200 + (i % 4) * 60;
            lastY = rect.top + 240 + ((i * 53) % 160);
            fire('pointerdown', lastX, lastY);
          }
          if (dragging) {
            lastX += 26;
            lastY += 14;
            fire('pointermove', lastX, lastY);
            dragLeft--;
            if (dragLeft <= 0) {
              fire('pointerup', lastX, lastY);
              dragging = false;
            }
          } else {
            const x = rect.left + 120 + (i % 6) * 60;
            const y = rect.top + 200 + ((i * 53) % 180);
            el.dispatchEvent(new WheelEvent('wheel', {
              deltaY: dy, clientX: x, clientY: y, bubbles: true, cancelable: true,
            }));
            fire('pointermove', x, y);
          }
          i++;
          if (performance.now() - t0 < durationMs) {
            requestAnimationFrame(tick);
          } else {
            if (dragging) fire('pointerup', lastX, lastY);
            metrics.endBurst();
          }
        };
        requestAnimationFrame(tick);
      },
      clearTileCache: () => store.clearCache(),
      setCacheBust: (token: string) => store.setCacheBust(token),
    };
  });

  const detailCam: Camera | null = anchor
    ? { x: anchor.x, y: anchor.y, scale: detailScale }
    : null;

  const crossMismatch = !!anchor && anchor.drawingId !== overviewDrawingId;
  const handleFit = () => setOverviewCam(fitToView(manifest, overviewSize.w, overviewSize.h));

  return (
    <div className="app">
      <Toolbar
        manifest={manifest}
        overviewDrawingId={overviewDrawingId}
        onSwitch={switchDrawing}
        overviewLayers={overviewLayers}
        onOverviewLayers={setOverviewLayers}
        fit={handleFit}
        hasCompare={hasCompare}
        onOpenCompare={onOpenCompare}
      />
      <div className="body">
        <div className="overview-col">
          <div className="panel-head">
            <span className="title">总览窗 · {overviewDrawing.title}</span>
            <span className="badge">连续缩放/平移</span>
            <span className={`badge ${liveP95.overview > 0 && liveP95.overview <= 50 ? 'ready' : liveP95.overview > 50 ? 'loading' : ''}`}>
              帧间隔 p95 {liveP95.overview > 0 ? `${liveP95.overview.toFixed(1)} ms` : '待交互'}
            </span>
          </div>
          <OverviewPanel
            manifest={manifest}
            store={store}
            drawing={overviewDrawing}
            cam={overviewCam}
            setCam={setOverviewCam}
            layers={overviewLayers}
            onResize={setOverviewSize}
            onPick={(v) => selectValve(overviewDrawingId, v)}
            targetValveId={anchor?.drawingId === overviewDrawingId ? anchor.targetValveId : null}
          />
        </div>

        <div className="detail-col">
          <div className="panel-head">
            <span className="title">局部窗</span>
            {anchor ? (
              <>
                <span className={`badge ${follow ? 'follow' : 'fixed'}`}>
                  {follow ? '跟随模式' : '已固定'}
                </span>
                <span className={`badge ${readiness.ready ? 'ready' : 'loading'}`}>
                  {readiness.ready
                    ? `可辨认 L${readiness.level}`
                    : `加载中 缺${readiness.missing}/${readiness.total}`}
                </span>
              </>
            ) : (
              <span className="badge">未锚定</span>
            )}
          </div>

          {!anchor || !detailCam || !anchorDrawing ? (
            <div className="detail-meta" style={{ flex: 1 }}>
              <p>在总览窗点击阀门标记，或使用下方按钮固定当前十字中心。</p>
              <button className="primary" style={{ width: '100%' }} onClick={fixCenter}>
                固定总览十字中心位置
              </button>
            </div>
          ) : (
            <div className="detail-body">
              <div className="detail-controls">
                <button
                  className={follow ? '' : 'active'}
                  onClick={() => setFollow(false)}
                  title="局部窗保持当前图纸与位置，总览换图不受影响"
                >固定</button>
                <button
                  className={follow ? 'active' : ''}
                  onClick={() => (follow ? setFollow(false) : followCurrent())}
                  title="明确让局部窗跟随总览当前图纸"
                >{follow ? '取消跟随' : '跟随到新图'}</button>
                <button onClick={() => setDetailScale((s) => clamp(s * 1.25, MIN_SCALE, MAX_SCALE))}>放大</button>
                <button onClick={() => setDetailScale((s) => clamp(s / 1.25, MIN_SCALE, MAX_SCALE))}>缩小</button>
                <LayerToggle layers={detailLayers} onChange={setDetailLayers} />
                <button onClick={fixCenter}>重新固定中心</button>
              </div>
              <div className="detail-meta">
                <div>图纸：<b>{anchorDrawing.title}</b>（{anchor.drawingId}）</div>
                <div>锚点世界坐标：<b>({Math.round(anchor.x)}, {Math.round(anchor.y)})</b>　倍率：<b>{detailScale.toFixed(2)}×</b></div>
                <div>目标阀位：<b>{anchor.targetValveId ?? '（自由位置）'}</b>　图层：
                  <b>{[detailLayers.base && '底图', detailLayers.pipes && '管线'].filter(Boolean).join(' + ') || '无'}</b>
                </div>
                <div>选定→可辨认耗时：
                  {latencyMs === null
                    ? <span className="latency-wait">等待目标级瓦片到齐…</span>
                    : <span className={latencyMs <= 1500 ? 'latency-good' : 'latency-wait'}>
                      {latencyMs.toFixed(0)} ms（阈值 1500 ms）
                    </span>}
                </div>
                {crossMismatch && (
                  <div style={{ color: 'var(--warn)', marginTop: 6 }}>
                    总览已切到「{overviewDrawing.title}」；本固定窗仍核原图「{anchorDrawing.title}」。
                    需要跟随时请点击【跟随到新图】，新图阀号辨认前无法确认。
                  </div>
                )}
              </div>
              <div
                ref={detailWrapRef}
                style={{ flex: 1, minHeight: 0, position: 'relative' }}
              >
                <TileView
                  ref={detailViewRef}
                  store={store}
                  drawingId={anchor.drawingId}
                  camera={detailCam}
                  layers={detailLayers}
                  priority="hi"
                  onFrameEnd={(t) => metrics.markFrame('detail', t)}
                />
                <div className="crosshair" />
              </div>
              <ConfirmBox
                drawing={anchorDrawing}
                value={confirmValveId}
                onChange={setConfirmValveId}
                disabled={!readiness.ready}
                onConfirm={() => confirmValve()}
                readiness={readiness}
              />
            </div>
          )}

          <Records records={records} />
        </div>
      </div>
      <div className="phase-bar">
        <span>阶段：<b>{phaseLabel}</b></span>
        <span>总览帧 p95：<span className={liveP95.overview > 0 && liveP95.overview <= 50 ? 'ok' : liveP95.overview > 50 ? 'bad' : ''}>
          {liveP95.overview > 0 ? `${liveP95.overview.toFixed(1)} / 50 ms` : '待交互'}
        </span></span>
        <span>局部帧 p95：{liveP95.detail > 0 ? `${liveP95.detail.toFixed(1)} ms` : '—'}</span>
        <span>瓦片缓存：{store.cache.size} 张（已加载 {store.stats.loaded}，累计 {formatBytes(store.stats.bytes)}）</span>
        <span>确认记录：{records.length} 条</span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- 工具栏
function Toolbar(props: {
  manifest: Manifest;
  overviewDrawingId: string;
  onSwitch: (id: string) => void;
  overviewLayers: LayerVis;
  onOverviewLayers: (l: LayerVis) => void;
  fit: () => void;
  hasCompare: boolean;
  onOpenCompare: () => void;
}) {
  const { manifest, overviewDrawingId, onSwitch, overviewLayers, onOverviewLayers, fit, hasCompare, onOpenCompare } = props;
  // 双版核图的两张样图由独立的“叠图核验台”使用，不混入双窗图册的图纸切换
  const atlasDrawings = manifest.drawings.filter((d) => !manifest.compare ||
    (d.id !== manifest.compare.oldDrawingId && d.id !== manifest.compare.newDrawingId));
  return (
    <div className="toolbar">
      <h1>泵站管网双窗图册</h1>
      <div className="group">
        {atlasDrawings.map((d) => (
          <button
            key={d.id}
            data-testid={`switch-${d.id}`}
            className={d.id === overviewDrawingId ? 'active' : ''}
            onClick={() => onSwitch(d.id)}
          >{d.title}</button>
        ))}
      </div>
      {hasCompare && (
        <>
          <div className="sep" />
          <button className="primary" data-testid="open-compare" onClick={onOpenCompare}>
            双版核图（旧版 vs 竣工）
          </button>
        </>
      )}
      <div className="sep" />
      <LayerToggle layers={overviewLayers} onChange={onOverviewLayers} />
      <button onClick={fit}>全图</button>
      <span className="muted">滚轮缩放 · 拖拽平移 · 点击阀位送局部窗</span>
    </div>
  );
}

function LayerToggle({ layers, onChange }: { layers: LayerVis; onChange: (l: LayerVis) => void }) {
  return (
    <div className="layer-toggle">
      <button
        className={layers.base ? 'active' : ''}
        onClick={() => onChange({ ...layers, base: !layers.base })}
      >底图</button>
      <button
        className={layers.pipes ? 'active' : ''}
        onClick={() => onChange({ ...layers, pipes: !layers.pipes })}
      >管线层</button>
    </div>
  );
}

// ---------------------------------------------------------------- 总览面板
function OverviewPanel(props: {
  manifest: Manifest;
  store: TileStore;
  drawing: Manifest['drawings'][number];
  cam: Camera;
  setCam: (c: Camera) => void;
  layers: LayerVis;
  onResize: (s: { w: number; h: number }) => void;
  onPick: (v: Valve) => void;
  targetValveId: string | null;
}) {
  const { manifest, store, drawing, cam, setCam, layers, onResize, onPick, targetValveId } = props;
  const wrapRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ x: number; y: number; cam: Camera; moved: boolean } | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });

  useEffect(() => {
    const el = wrapRef.current!;
    const ro = new ResizeObserver(() => {
      const rect = el.getBoundingClientRect();
      const s = { w: rect.width, h: rect.height };
      setSize(s);
      onResize(s);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [onResize]);

  // 非被动 wheel，确保可阻止页面滚动
  useEffect(() => {
    const el = wrapRef.current!;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
      setCam(clampCamera(
        zoomAt(cam, factor, e.clientX - rect.left, e.clientY - rect.top, rect.width, rect.height),
        manifest.width, manifest.height, rect.width, rect.height,
      ));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [cam, manifest, setCam]);

  const onPointerDown = (e: React.PointerEvent) => {
    try {
      (e.target as Element).setPointerCapture?.(e.pointerId);
    } catch {
      // 合成事件的 pointerId 可能不是活动指针，捕获失败不影响拖拽逻辑
    }
    dragRef.current = { x: e.clientX, y: e.clientY, cam, moved: false };
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const d = dragRef.current;
    if (!d) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) d.moved = true;
    const rect = wrapRef.current!.getBoundingClientRect();
    setCam(clampCamera(
      { ...d.cam, x: d.cam.x - dx / d.cam.scale, y: d.cam.y - dy / d.cam.scale },
      manifest.width, manifest.height, rect.width, rect.height,
    ));
  };
  const onPointerUp = (e: React.PointerEvent) => {
    const d = dragRef.current;
    dragRef.current = null;
    if (!d || d.moved) return;
    const rect = wrapRef.current!.getBoundingClientRect();
    const wpt = screenToWorld(cam, e.clientX - rect.left, e.clientY - rect.top, rect.width, rect.height);
    const v = nearestValve(drawing, wpt.x, wpt.y, 26 / cam.scale);
    if (v) onPick(v);
  };

  const markers = useMemo(() => {
    const { w, h } = size;
    if (w === 0) return null;
    return drawing.valves.map((v) => {
      const rawX = (v.x - cam.x) * cam.scale + w / 2;
      const rawY = (v.y - cam.y) * cam.scale + h / 2;
      // 标记（含阀号标签）夹取到视口内，避免标签溢出画布导致“看不清/点不到”
      if (rawX < -120 || rawX > w + 120 || rawY < -60 || rawY > h + 60) return null;
      const sx = Math.min(Math.max(rawX, 46), w - 46);
      const sy = Math.min(Math.max(rawY, 30), h - 12);
      return (
        <div
          key={v.id}
          className={`valve-marker${v.id === targetValveId ? ' target' : ''}`}
          style={{ left: sx, top: sy }}
          data-testid={`marker-${drawing.id}-${v.id}`}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            onPick(v);
          }}
          title={`${v.id} @ (${v.x},${v.y})`}
        >
          <span className="tag">{v.id}</span>
          <span className="dot" />
        </div>
      );
    });
  }, [drawing, cam, targetValveId, onPick, size]);

  return (
    <div
      className="tile-wrap"
      ref={wrapRef}
      style={{ touchAction: 'none', cursor: 'grab' }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onDoubleClick={(e) => {
        const rect = wrapRef.current!.getBoundingClientRect();
        setCam(clampCamera(
          zoomAt(cam, 1.6, e.clientX - rect.left, e.clientY - rect.top, rect.width, rect.height),
          manifest.width, manifest.height, rect.width, rect.height,
        ));
      }}
    >
      <TileView
        store={store}
        drawingId={drawing.id}
        camera={cam}
        layers={layers}
        priority="lo"
        onFrameEnd={(t) => metrics.markFrame('overview', t)}
      />
      <div className="valve-layer">{markers}</div>
      <div className="crosshair" />
      <div className="hud">
        <span>倍率 <b>{(cam.scale * 100).toFixed(0)}%</b></span>
        <span>中心 <b>({Math.round(cam.x)}, {Math.round(cam.y)})</b></span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- 确认框 / 记录表
function ConfirmBox(props: {
  drawing: Manifest['drawings'][number];
  value: string;
  onChange: (v: string) => void;
  disabled: boolean;
  onConfirm: () => void;
  readiness: Readiness;
}) {
  const { drawing, value, onChange, disabled, onConfirm, readiness } = props;
  return (
    <div className="confirm-box">
      <div className="muted" style={{ marginBottom: 4 }}>
        核对局部窗中可辨认的阀号后确认（目标级瓦片未到齐时按钮锁定）
      </div>
      <select
        data-testid="confirm-select"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      >
        <option value="" disabled>选择读到的阀号…</option>
        {drawing.valves.map((v) => (
          <option key={v.id} value={v.id}>{v.id}（{v.x}, {v.y}）</option>
        ))}
      </select>
      <div className="row">
        <button
          className="good"
          data-testid="confirm-btn"
          disabled={disabled || !value}
          onClick={onConfirm}
          title={readiness.ready ? '' : '新图该位置阀号尚不能辨认，禁止确认'}
        >确认阀号</button>
      </div>
    </div>
  );
}

function Records({ records }: { records: Confirmation[] }) {
  return (
    <div className="records">
      <h3>确认记录（图纸 / 图层 / 阀号一一对应）</h3>
      {records.length === 0 ? (
        <div className="empty-note">尚无确认。局部窗可辨认后，选择阀号并点击【确认阀号】。</div>
      ) : (
        <table className="records-table">
          <thead>
            <tr><th>编号</th><th>阶段</th><th>图纸</th><th>阀号</th><th>模式</th><th>图层</th><th>耗时</th></tr>
          </thead>
          <tbody>
            {records.map((r) => (
              <tr key={r.id} data-testid={`record-${r.id}`}>
                <td>{r.id}</td>
                <td>{r.phase}</td>
                <td title={r.drawingTitle}>{r.drawingId}</td>
                <td><b>{r.valveId}</b></td>
                <td>{r.mode === 'fixed' ? '固定' : '跟随'}</td>
                <td>{[r.layers.base && '底', r.layers.pipes && '管'].filter(Boolean).join('+')}</td>
                <td>{r.latencyMs === null ? '-' : `${Math.round(r.latencyMs)}ms`}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- 工具函数
function initialCamera(m: Manifest): Camera {
  return fitToView(m, 600, 680);
}

function fitToView(m: Manifest, viewW: number, viewH: number): Camera {
  const scale = Math.min(viewW / m.width, viewH / m.height) * 0.98;
  return { x: m.width / 2, y: m.height / 2, scale };
}

function nearestValve(drawing: Manifest['drawings'][number], x: number, y: number, maxDist: number): Valve | null {
  let best: Valve | null = null;
  let bestD = maxDist;
  for (const v of drawing.valves) {
    const d = Math.hypot(v.x - x, v.y - y);
    if (d < bestD) {
      bestD = d;
      best = v;
    }
  }
  return best;
}

/**
 * 计算让“阀体 + 阀号标签”完整落在局部窗内的取景中心与倍率。
 * 标签包围框按生成器中的字号（46px 粗体）与内边距估算。
 */
function fitFraming(v: Valve, viewW: number, viewH: number): { cx: number; cy: number; scale: number } {
  const textW = v.name.length * 28;
  const label = {
    x0: v.x + v.labelDx - 14,
    y0: v.y + v.labelDy - 14,
    x1: v.x + v.labelDx + textW + 26,
    y1: v.y + v.labelDy + 72,
  };
  const valve = { x0: v.x - 80, y0: v.y - 150, x1: v.x + 80, y1: v.y + 84 };
  const pad = 26;
  const bx0 = Math.min(label.x0, valve.x0) - pad;
  const bx1 = Math.max(label.x1, valve.x1) + pad;
  const by0 = Math.min(label.y0, valve.y0) - pad;
  const by1 = Math.max(label.y1, valve.y1) + pad;
  const scale = clamp(Math.min(viewW / (bx1 - bx0), viewH / (by1 - by0)), 0.15, 2.5);
  return { cx: (bx0 + bx1) / 2, cy: (by0 + by1) / 2, scale };
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / 1024 / 1024).toFixed(2)} MiB`;
}
