import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  Affine,
  Camera,
  CompareChange,
  CompareFiducial,
  CompareFiducialPair,
  Confirmation,
  LayerVis,
  Manifest,
  Point,
  Valve,
} from '../types';
import { TileStore } from '../tile/store';
import DualTileView, { type DualTileViewHandle } from './DualTileView';
import {
  applyAffine,
  fitAffine,
  fitRobust,
  invertAffine,
  screenToOld,
  worldToScreen,
  type FitResult,
  type PointPair,
} from './align';
import { clamp, clampCamera, MAX_SCALE, MIN_SCALE, zoomAt } from '../geo';
import { metrics } from '../metrics';

const BOTH: LayerVis = { base: true, pipes: true };

type SessionId = 'old' | 'new';

interface ReviewSession {
  id: SessionId;
  title: string;
  revisionId: string;
  reviewPoint: Point | null;
  reviewValve: string;
}

interface BaselineRevision {
  id: string;
  number: number;
  label: string;
  at: number;
  controlPoints: CompareFiducialPair[];
  affine: Affine;
  inliers: string[];
  outliers: string[];
  /** 残差偏大、待人工核对的点（仍被采用，不被剔除） */
  suspects: string[];
  rms: number;
  maxResidual: number;
  origin: 'initial' | 'correction' | 'field';
}

interface EvidenceRecord extends Confirmation {
  sessionId: SessionId;
  reviewSource: string;
  baselineId: string;
  baselineNumber: number;
  inliers: string[];
  outliers: string[];
  maxResidualWorld: number;
  reviewMode: 'fixed' | 'follow';
  postStopReadableMs: number | null;
}

interface Readiness {
  ready: boolean;
  oldMissing: number;
  newMissing: number;
  level: number;
}

const RECORD_LIMIT = 20;

interface Props {
  manifest: Manifest;
  store: TileStore;
  onExit: () => void;
}

export default function CompareWorkspace({ manifest, store, onExit }: Props) {
  const cmp = manifest.compare!;
  const newD = manifest.drawings.find((d) => d.id === cmp.newDrawingId)!;
  const oldD = manifest.drawings.find((d) => d.id === cmp.oldDrawingId)!;

  // ------------------------------------------------------------- 基线修订
  // 初判基线：直接采用“初判基准（含一个认错点）”做最小二乘拟合——
  // 这正是会审人员尚未复核时的对齐结果：认错点把整体配准带偏。
  // 应用内不再自动“猜”认错点，避免掩盖问题；由用户在图上去核对更正。
  const initialFit = useMemo(() => {
    const pairs = toPairs(cmp.initialAlignment.controlPoints)!;
    const aff = fitAffine(pairs)!;
    // 仍标注与拟合最不符的点，作为“待核对”提示（但不据此移除）
    const residuals: Record<string, { x: number; y: number }> = {};
    let maxResidual = 0;
    let sumSq = 0;
    for (const p of pairs) {
      const q = applyAffine(aff, p.src);
      const dd = { x: q.x - p.dst.x, y: q.y - p.dst.y };
      residuals[p.id] = dd;
      const dist = Math.hypot(dd.x, dd.y);
      maxResidual = Math.max(maxResidual, dist);
      sumSq += dist * dist;
    }
    // 识别“认错点”：把每个被采用的旧点与图册登记的该基准旧位置（fid.old）比较，
    // 相差过大即判为认错（未复核时四点残差都会被 80px 级配准误差“摊平”，
    //  用残差无法区分；登记坐标是可用的外部依据）。
    const suspects = pairs
      .filter((p) => {
        const reg = cmp.fiducials.find((f) => f.id === p.id);
        if (!reg) return false;
        return Math.hypot(p.src.x - reg.old.x, p.src.y - reg.old.y) > 100;
      })
      .map((p) => p.id);
    return {
      affine: aff,
      inliers: pairs.map((p) => p.id),   // 初判基线四点全采用，不自动剔除
      outliers: [] as string[],           // 未删点
      suspects,                            // 仅标注“残差偏大、需核对”
      residuals,
      rms: Math.sqrt(sumSq / pairs.length),
      maxResidual,
    };
  }, [cmp]);
  const initialRevision = useMemo<BaselineRevision>(() => ({
    id: 'rev0',
    number: 0,
    label: cmp.initialAlignment.label,
    at: 0,
    controlPoints: cmp.initialAlignment.controlPoints,
    affine: initialFit.affine,
    inliers: initialFit.inliers,
    outliers: initialFit.outliers,
    suspects: initialFit.suspects,
    rms: initialFit.rms,
    maxResidual: initialFit.maxResidual,
    origin: 'initial',
  }), [cmp, initialFit]);

  const [revisions, setRevisions] = useState<BaselineRevision[]>([initialRevision]);
  const revisionsRef = useRef(revisions);
  revisionsRef.current = revisions;

  const [sessions, setSessions] = useState<Record<SessionId, ReviewSession>>(() => ({
    old: {
      id: 'old', title: cmp.historical.sessionTitle, revisionId: 'rev0',
      reviewPoint: cmp.historical.oldPx, reviewValve: cmp.historical.valveName,
    },
    new: { id: 'new', title: '新会审（现场复核）', revisionId: 'rev0', reviewPoint: null, reviewValve: '' },
  }));
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;

  const [activeId, setActiveId] = useState<SessionId>('new');
  const activeSession = sessions[activeId];
  const activeRevision = revisions.find((r) => r.id === activeSession.revisionId) ?? revisions[0];

  // ------------------------------------------------------------- 视图
  const wrapRef = useRef<HTMLDivElement>(null);
  const viewSizeRef = useRef({ w: 820, h: 520 });
  const [viewSize, setViewSize] = useState(viewSizeRef.current);
  const [cam, setCam] = useState<Camera>(() => ({ x: 3400, y: 3300, scale: 0.30 }));
  const camRef = useRef(cam);
  camRef.current = cam;
  const [dividerScreenX, setDividerScreenX] = useState(400);
  const dividerScreenRef = useRef(dividerScreenX);
  dividerScreenRef.current = dividerScreenX;
  const [dragging, setDragging] = useState(false);
  const [layers, setLayers] = useState<LayerVis>(BOTH);

  // ------------------------------------------------------------- 纠正
  const [picks, setPicks] = useState<{ fiducialId: string; old: Point; asBuilt: Point }[]>([]);
  const picksRef = useRef(picks);
  picksRef.current = picks;
  const [correctionMode, setCorrectionMode] = useState(false);
  const correctionRef = useRef(correctionMode);
  correctionRef.current = correctionMode;
  const [fieldMode, setFieldMode] = useState<'none' | 'new' | 'old'>('none');
  const fieldModeRef = useRef(fieldMode);
  fieldModeRef.current = fieldMode;
  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef(0);
  const showToast = useCallback((txt: string, ms = 3200) => {
    setToast(txt);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), ms);
  }, []);
  const [awaitingAdoption, setAwaitingAdoption] = useState(false);
  const awaitingRef = useRef(awaitingAdoption);
  awaitingRef.current = awaitingAdoption;

  // 停手计时
  const settleTimer = useRef(0);
  const postStopTargetRef = useRef(0);
  const markSettle = useCallback(() => {
    window.clearTimeout(settleTimer.current);
    postStopTargetRef.current = performance.now();
    settleTimer.current = window.setTimeout(() => setSettledTick((n) => n + 1), 220);
  }, []);
  const [, setSettledTick] = useState(0);

  // ------------------------------------------------------------- 确认/记录
  const [records, setRecords] = useState<EvidenceRecord[]>([]);
  const recordsRef = useRef(records);
  recordsRef.current = records;
  const [confirmValve, setConfirmValve] = useState('');
  const [readiness, setReadiness] = useState<Readiness>({ ready: false, oldMissing: 0, newMissing: 0, level: 0 });
  const readinessRef = useRef(readiness);
  readinessRef.current = readiness;
  const [liveP95, setLiveP95] = useState(0);
  const detailRef = useRef<DualTileViewHandle>(null);
  const lastAnchorRef = useRef(performance.now());

  useEffect(() => {
    const t = window.setInterval(() => {
      const r = detailRef.current?.readiness();
      if (!r) return;
      const prev = readinessRef.current;
      if (prev.ready !== r.ready || prev.oldMissing !== r.oldMissing ||
        prev.newMissing !== r.newMissing || prev.level !== r.level) setReadiness(r);
    }, 60);
    return () => window.clearInterval(t);
  }, []);

  useEffect(() => {
    const t = window.setInterval(() => setLiveP95(metrics.getLastBurstP95('compare')), 300);
    return () => window.clearInterval(t);
  }, []);

  const [changesChecked, setChangesChecked] = useState<Record<string, boolean>>({});
  const [showMarks, setShowMarks] = useState(true);

  // ------------------------------------------------------------- 几何辅助
  const toWorld = (sx: number, sy: number): Point => {
    const c = camRef.current;
    const s = viewSizeRef.current;
    return { x: c.x + (sx - s.w / 2) / c.scale, y: c.y + (sy - s.h / 2) / c.scale };
  };
  const dividerWorldX = cam.x + (dividerScreenX - viewSize.w / 2) / cam.scale;

  const applyActive = (p: Point): Point => applyAffine(activeRevision.affine, p);
  const oldPxForWorld = (p: Point): Point => applyAffine(invertAffine(activeRevision.affine), p);

  // ------------------------------------------------------------- 交互
  const zoomTo = useCallback((scale: number) => {
    setCam((c) => clampCamera({ ...c, scale: clamp(scale, MIN_SCALE, MAX_SCALE) },
      cmp.width, cmp.height, viewSizeRef.current.w, viewSizeRef.current.h));
    markSettle();
  }, [cmp.height, cmp.width, markSettle]);

  const onWheel = (e: React.WheelEvent) => {
    e.preventDefault();
    const rect = wrapRef.current!.getBoundingClientRect();
    const factor = e.deltaY < 0 ? 1.25 : 1 / 1.25;
    setCam((c) => clampCamera(
      zoomAt(c, factor, e.clientX - rect.left, e.clientY - rect.top, rect.width, rect.height),
      cmp.width, cmp.height, rect.width, rect.height,
    ));
    markSettle();
  };

  const panRef = useRef<{ x: number; y: number; cam: Camera; moved: boolean } | null>(null);
  const onPointerDown = (e: React.PointerEvent) => {
    (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
    panRef.current = { x: e.clientX, y: e.clientY, cam, moved: false };
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const d = panRef.current;
    if (!d) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) d.moved = true;
    if (!d.moved) return;
    setCam(clampCamera(
      { ...d.cam, x: d.cam.x - dx / d.cam.scale, y: d.cam.y - dy / d.cam.scale },
      cmp.width, cmp.height, viewSizeRef.current.w, viewSizeRef.current.h,
    ));
    markSettle();
  };
  const onPointerUp = (e: React.PointerEvent) => {
    const d = panRef.current;
    panRef.current = null;
    if (!d || d.moved) return;
    const rect = wrapRef.current!.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    handleClick(sx, sy, toWorld(sx, sy));
  };

  const handleClick = (sx: number, sy: number, wpt: Point) => {
    const s = viewSizeRef.current;
    if (fieldModeRef.current !== 'none') {
      const oldPt = screenToOld(activeRevision.affine, camRef.current, s.w, s.h, sx, sy);
      const fid = nearestFiducialImpl(oldPt, cmp.fiducials, Math.max(20, 22 / camRef.current.scale));
      if (fid) placeFieldPoint(fieldModeRef.current, fid.id, oldPt);
      else showToast('点击处附近没有基准点，可先放大到基准标再点');
      return;
    }
    if (correctionRef.current) {
      const oldPt = screenToOld(activeRevision.affine, camRef.current, s.w, s.h, sx, sy);
      const fid = nearestFiducialImpl(oldPt, cmp.fiducials, Math.max(20, 22 / camRef.current.scale));
      if (!fid) { showToast('点击处附近没有基准点'); return; }
      setPicks((ps) => {
        const next = ps.filter((p) => p.fiducialId !== fid.id);
        next.push({ fiducialId: fid.id, old: { x: round2(oldPt.x), y: round2(oldPt.y) }, asBuilt: fid.asBuilt });
        return next;
      });
      showToast(`已更正 ${fid.id}（旧扫描件取 ${fid.label}）；选齐后点【应用更正】`);
      return;
    }
    const v = nearestValveAt(wpt, valveOptions, Math.max(24, 28 / camRef.current.scale));
    if (v) {
      setSessions((st) => ({
        ...st,
        [activeId]: { ...st[activeId], reviewPoint: oldPxForWorld(v), reviewValve: v.id },
      }));
      setConfirmValve(v.id);
      lastAnchorRef.current = performance.now();
    }
  };

  // 分界拖动
  const dividerDrag = useRef(false);
  const onDividerDown = (e: React.PointerEvent) => {
    e.stopPropagation();
    dividerDrag.current = true;
    (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
    setDragging(true);
  };
  const onDividerMove = (e: React.PointerEvent) => {
    if (!dividerDrag.current) return;
    const rect = wrapRef.current!.getBoundingClientRect();
    setDividerScreenX(clamp(e.clientX - rect.left, 0, rect.width));
  };
  const onDividerUp = () => {
    if (!dividerDrag.current) return;
    dividerDrag.current = false;
    setDragging(false);
    markSettle();
  };

  // ------------------------------------------------------------- 修订/现场
  const addRevision = (
    cp: CompareFiducialPair[], fit: FitResult, origin: BaselineRevision['origin'], label: string,
  ): BaselineRevision => {
    const list = revisionsRef.current;
    const number = Math.max(...list.map((r) => r.number)) + 1;
    const rev: BaselineRevision = {
      id: `rev${number}`, number, label, at: performance.now(),
      controlPoints: cp, affine: fit.affine,
      inliers: fit.inliers, outliers: fit.outliers, suspects: fit.outliers,
      rms: fit.rms, maxResidual: fit.maxResidual, origin,
    };
    const next = [...list, rev];
    revisionsRef.current = next;
    setRevisions(next);
    return rev;
  };

  const commitCorrection = useCallback(() => {
    const seen = new Set<string>();
    for (const p of picksRef.current) {
      if (seen.has(p.fiducialId)) { showToast('同一基准点重复取点，请撤销多余点'); return false; }
      seen.add(p.fiducialId);
    }
    const cp: CompareFiducialPair[] = picksRef.current.map((p) => ({
      fiducialId: p.fiducialId, old: { x: round2(p.old.x), y: round2(p.old.y) }, asBuilt: p.asBuilt,
    }));
    if (cp.length < 3) { showToast(`有效基准点只有 ${cp.length} 个，至少需要 3 个`); return false; }
    const fit = fitRobust(toPairs(cp)!);
    if (!fit) { showToast('拟合失败：基准点近乎共线，请拉开选取'); return false; }
    const rev = addRevision(cp, fit, 'correction', `基准更正 rev${revisionsRef.current.length}`);
    // 新会审立即采用复核后的基线；旧会审继续钉住原基线，等用户显式采用
    setSessions((st) => ({ ...st, new: { ...st.new, revisionId: rev.id } }));
    setActiveId('new');
    setPicks([]);
    setCorrectionMode(false);
    setAwaitingAdoption(true);
    showToast(
      `已生成 ${rev.label}：采用 ${rev.inliers.length} 点，剔除 ${rev.outliers.length ? '认错/超差 ' + rev.outliers.join('、') : '无'}，RMS ${rev.rms.toFixed(1)} px。新会审已采用；旧版会审仍钉住 rev0——请显式选择“旧会审采用本次更正”或“保持旧基准”。`,
      5600,
    );
    return true;
  }, [showToast]);

  const adoptIntoOld = (revId?: string) => {
    const rev = revisionsRef.current.find((r) => r.id === (revId ?? sessionsRef.current.new.revisionId));
    if (!rev) return;
    setSessions((st) => ({ ...st, old: { ...st.old, revisionId: rev.id } }));
    setAwaitingAdoption(false);
    showToast(`旧版会审已显式采用 ${rev.label}。历史确认依据仍保留原基线；此后回查按新基准进行。`);
  };

  const placeFieldPoint = (target: SessionId, fiducialId: string, oldPt: Point) => {
    const sess = sessionsRef.current[target];
    const fid = cmp.fiducials.find((f) => f.id === fiducialId);
    if (!fid) return false;
    const base = (revisionsRef.current.find((r) => r.id === sess.revisionId) ?? revisionsRef.current[0]).controlPoints;
    const cp = base.filter((p) => p.fiducialId !== fiducialId);
    cp.push({ fiducialId, old: { x: round2(oldPt.x), y: round2(oldPt.y) }, asBuilt: fid.asBuilt });
    const fit = fitRobust(toPairs(cp)!);
    if (!fit) { showToast('现场复核点不足以重新拟合（至少 3 点）'); setFieldMode('none'); return false; }
    const before = revisionsRef.current.find((r) => r.id === sess.revisionId) ?? revisionsRef.current[0];
    const rev = addRevision(cp, fit, 'field', `现场复核 ${fiducialId}`);
    setSessions((st) => ({ ...st, [target]: { ...st[target], revisionId: rev.id } }));
    if (target === 'new') {
      if (sessionsRef.current.old.revisionId !== rev.id) setAwaitingAdoption(true);
      setActiveId('new');
      showToast(`已按现场复核 ${fiducialId} 更新新会审基线 ${rev.label}；相对上一基线最大漂移 ${maxPointDrift(before.affine, rev.affine).toFixed(2)} 世界px。旧版会审仍钉住旧基准。`, 5000);
    } else {
      showToast(`旧版会审按现场复核 ${fiducialId} 更新到 ${rev.label}（${rev.inliers.length} 点，RMS ${rev.rms.toFixed(1)}px）。`);
    }
    setFieldMode('none');
    return true;
  };

  // ------------------------------------------------------------- 确认
  const makeRecord = (sid: SessionId, valveId: string): EvidenceRecord | null => {
    const sess = sessionsRef.current[sid];
    const rev = revisionsRef.current.find((r) => r.id === sess.revisionId) ?? revisionsRef.current[0];
    const valve = (sid === 'old' ? oldD : newD).valves.find((v) => v.id === valveId);
    const world = sess.reviewPoint ? applyAffine(rev.affine, sess.reviewPoint) : { x: valve?.x ?? 0, y: valve?.y ?? 0 };
    return {
      id: `R${String(recordsRef.current.length + 1).padStart(3, '0')}`,
      at: Date.now(), phase: `${sid === 'old' ? '旧版会审' : '新会审'}/${rev.id}`,
      drawingId: sid === 'old' ? cmp.oldDrawingId : cmp.newDrawingId,
      drawingTitle: sid === 'old' ? oldD.title : newD.title,
      valveId, mode: 'fixed', layers: { ...layers },
      scale: camRef.current.scale, worldX: Math.round(world.x), worldY: Math.round(world.y),
      latencyMs: Math.round(performance.now() - lastAnchorRef.current),
      sessionId: sid,
      reviewSource: sid === 'old' ? '旧版会审回查' : '新会审现场复核',
      baselineId: rev.id, baselineNumber: rev.number,
      inliers: rev.inliers, outliers: rev.outliers,
      maxResidualWorld: round2(rev.maxResidual),
      reviewMode: sid === 'old' ? 'fixed' : 'follow',
      postStopReadableMs: postStopTargetRef.current > 0 ? round2(performance.now() - postStopTargetRef.current) : null,
    };
  };

  const confirm = (override?: string) => {
    const valveId = override ?? confirmValve;
    if (!valveId || !readinessRef.current.ready) return;
    const rec = makeRecord(activeId, valveId);
    if (!rec) return;
    recordsRef.current = [...recordsRef.current, rec].slice(-RECORD_LIMIT);
    setRecords(recordsRef.current);
    lastAnchorRef.current = performance.now();
  };

  // ------------------------------------------------------------- 定位工具
  const centerOnWorld = (p: Point, scale?: number) => {
    setCam(clampCamera({ x: p.x, y: p.y, scale: scale ?? camRef.current.scale },
      cmp.width, cmp.height, viewSizeRef.current.w, viewSizeRef.current.h));
    markSettle();
  };
  const locateFiducial = (fidId: string) => {
    const f = cmp.fiducials.find((x) => x.id === fidId);
    if (!f) return;
    const rev = activeRevision;
    const oldPt = rev.controlPoints.find((p) => p.fiducialId === fidId)?.old ?? f.old;
    centerOnWorld(applyAffine(rev.affine, oldPt), 1.1);
    // 分界放到基准点右侧一点，左右各显一半
    const s = viewSizeRef.current;
    const w = applyAffine(rev.affine, oldPt);
    setDividerScreenX(clamp((w.x - camRef.current.x) * camRef.current.scale + s.w / 2, 0, s.w));
  };
  const locateChange = (ch: CompareChange) => {
    const s = viewSizeRef.current;
    centerOnWorld(ch.newPos, 0.9);
    // 把分界放到改动位置的左侧一点：右侧（竣工）显改动处，左侧（旧版）显原状
    setDividerScreenX(clamp(s.w / 2 - 40, 0, s.w));
    setChangesChecked((m) => ({ ...m, [ch.id]: true }));
  };
  const locateShared = (m: { label: string; x: number; y: number }) => centerOnWorld({ x: m.x, y: m.y }, 0.85);

  // ------------------------------------------------------------- 演练 API
  useEffect(() => {
    const api = {
      ...(window.__atlas ?? {}),
      getState: () => ({
        app: 'compare',
        activeSessionId: activeId,
        sessions,
        revisions: revisions.map((r) => ({
          id: r.id, number: r.number, label: r.label, origin: r.origin, inliers: r.inliers,
          outliers: r.outliers, suspects: r.suspects, rms: round2(r.rms), maxResidual: round2(r.maxResidual), affine: r.affine,
          controlPoints: r.controlPoints,
        })),
        cam, dividerScreenX, dividerWorldX, viewSize, readiness, records,
        liveP95, picks, correctionMode, fieldMode, awaitingAdoption, changesChecked, toast,
        compare: cmp,
        storeStats: { ...store.stats, cacheEntries: store.cache.size },
        cacheKeys: [...(store as unknown as { cache: Map<string, unknown> }).cache.keys()],
      }),
      markPhase: (name: string) => metrics.markPhase(name),
      getFrameP95: (panel: string, since: number) => metrics.frameIntervalP95(panel as never, since),
      getBurstP95: () => metrics.burstIntervalP95('compare'),
      getLastBurstP95: () => metrics.getLastBurstP95('compare'),
      beginBurst: () => metrics.beginBurst('compare'),
      endBurst: () => metrics.endBurst('compare'),
      getPhaseResources: (phase: string) => metrics.resourcesInPhase(phase),
      getStoreStats: () => ({ ...store.stats, cacheEntries: store.cache.size }),
      getInflight: () => store.inflightCount,
      getResourceEntries: () => metrics.snapshot(),
      getReadiness: () => detailRef.current?.readiness() ?? { ready: false, oldMissing: 0, newMissing: 0, level: 0 },
      resetMetrics: () => metrics.reset(),
      clearTileCache: () => store.clearCache(),
      setCacheBust: (token: string) => store.setCacheBust(token),
      setActiveSession: (sid: SessionId, opt?: { center?: boolean }) => {
        setActiveId(sid);
        const sess = sessionsRef.current[sid];
        if (opt?.center && sess.reviewPoint) {
          const rev = revisionsRef.current.find((r) => r.id === sess.revisionId) ?? revisionsRef.current[0];
          centerOnWorld(applyAffine(rev.affine, sess.reviewPoint));
        }
        lastAnchorRef.current = performance.now();
      },
      setReviewValve: (sid: SessionId, valveId: string) => {
        const d = sid === 'old' ? oldD : newD;
        const v = d.valves.find((x) => x.id === valveId);
        if (!v) return false;
        const rev = revisionsRef.current.find((r) => r.id === sessionsRef.current[sid].revisionId) ?? revisionsRef.current[0];
        const pt = applyAffine(invertAffine(rev.affine), { x: v.x, y: v.y });
        setSessions((st) => ({ ...st, [sid]: { ...st[sid], reviewPoint: pt, reviewValve: valveId } }));
        setActiveId(sid);
        centerOnWorld({ x: v.x, y: v.y });
        lastAnchorRef.current = performance.now();
        setConfirmValve(valveId);
        return true;
      },
      setReviewPixel: (sid: SessionId, oldPt: Point, valve: string, opt?: { center?: boolean }) => {
        setSessions((st) => ({ ...st, [sid]: { ...st[sid], reviewPoint: oldPt, reviewValve: valve } }));
        setActiveId(sid);
        const rev = revisionsRef.current.find((r) => r.id === sessionsRef.current[sid].revisionId) ?? revisionsRef.current[0];
        if (opt?.center !== false) centerOnWorld(applyAffine(rev.affine, oldPt));
        lastAnchorRef.current = performance.now();
        setConfirmValve(valve);
      },
      correctFiducial: (fiducialId: string, oldPt: Point | null) => {
        const fid = cmp.fiducials.find((f) => f.id === fiducialId);
        if (!fid) return false;
        // oldPt=null 表示用“修正后的真实点”，否则按传入的（认错的）旧点
        const pt = oldPt ?? fid.old;
        setPicks((ps) => {
          const next = ps.filter((p) => p.fiducialId !== fiducialId);
          next.push({ fiducialId, old: { x: round2(pt.x), y: round2(pt.y) }, asBuilt: fid.asBuilt });
          return next;
        });
        return true;
      },
      clearPicks: () => setPicks([]),
      setCorrectionMode: (on: boolean) => setCorrectionMode(on),
      applyPicksCorrection: () => commitCorrection(),
      adoptIntoOld: (revId?: string) => adoptIntoOld(revId),
      keepOldBaseline: () => { setAwaitingAdoption(false); showToast('旧版会审继续钉住 rev0；历史确认依据不变。'); },
      setFieldMode: (mode: 'none' | 'new' | 'old') => setFieldMode(mode),
      placeFieldPoint: (mode: 'none' | 'new' | 'old', fiducialId: string, oldPt: Point) =>
        mode !== 'none' ? placeFieldPoint(mode, fiducialId, oldPt) : false,
      confirmFor: (sid: SessionId, valveId: string) => {
        const rec = makeRecord(sid, valveId);
        if (!rec) return null;
        recordsRef.current = [...recordsRef.current, rec].slice(-RECORD_LIMIT);
        setRecords(recordsRef.current);
        return rec;
      },
      setDividerScreenX: (x: number) => setDividerScreenX(clamp(x, 0, viewSizeRef.current.w)),
      setDividerFraction: (f: number) => setDividerScreenX(clamp(f, 0, 1) * viewSizeRef.current.w),
      setCamera: (c: Camera) => setCam(c),
      setZoom: (scale: number) => zoomTo(scale),
      zoomAtPixel: (factor: number, sx: number, sy: number) => {
        const s = viewSizeRef.current;
        setCam((c) => clampCamera(zoomAt(c, factor, sx, sy, s.w, s.h), cmp.width, cmp.height, s.w, s.h));
        markSettle();
      },
      locateChange: (changeId: string) => { const ch = cmp.changes.find((c) => c.id === changeId); if (ch) locateChange(ch); },
      locateShared: (label: string) => { const m = cmp.sharedMarkers.find((x) => x.label === label); if (m) locateShared(m); },
      locateFiducial,
      startDividerDrive: (durationMs: number) => startDividerDrive(durationMs),
      startZoomDrive: (durationMs: number, sx: number, sy: number) => startZoomDrive(durationMs, sx, sy),
      /** 期望屏幕位置（供 drill 按当前相机核验实际渲染内容） */
      expectedScreen: (world: Point) => {
        const s = viewSizeRef.current;
        return { x: (world.x - camRef.current.x) * camRef.current.scale + s.w / 2,
          y: (world.y - camRef.current.y) * camRef.current.scale + s.h / 2 };
      },
    };
    window.__atlas = api as never;
  });

  const startDividerDrive = (durationMs: number) => {
    metrics.beginBurst('compare');
    setDragging(true);
    const t0 = performance.now();
    const tick = () => {
      const t = performance.now() - t0;
      if (t >= durationMs) {
        setDragging(false);
        markSettle();
        metrics.endBurst('compare');
        return;
      }
      const pos = 0.18 + 0.64 * (0.5 + 0.5 * Math.sin(t / 420));
      setDividerScreenX(clamp(pos * viewSizeRef.current.w, 0, viewSizeRef.current.w));
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  };

  const startZoomDrive = (durationMs: number, sx: number, sy: number) => {
    metrics.beginBurst('compare');
    setDragging(true);
    const t0 = performance.now();
    const step = () => {
      const t = performance.now() - t0;
      if (t >= durationMs) {
        setDragging(false);
        markSettle();
        metrics.endBurst('compare');
        return;
      }
      const phase = 0.5 + 0.5 * Math.sin(t / 380);
      const targetScale = 0.10 * Math.pow(18, phase);
      const s = viewSizeRef.current;
      setCam((c) => clampCamera(zoomAt(c, targetScale / c.scale, sx, sy, s.w, s.h),
        cmp.width, cmp.height, s.w, s.h));
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  };

  // ------------------------------------------------------------- resize
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        viewSizeRef.current = { w: r.width, h: r.height };
        setViewSize({ w: r.width, h: r.height });
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // ------------------------------------------------------------- 标记层
  const markers = useMemo(() => {
    if (!showMarks) return null;
    const s = viewSize;
    const w2s = (p: Point) => worldToScreen(cam, s.w, s.h, p);
    const items: Array<{ key: string; x: number; y: number; cls: string; text: string; onClick?: () => void }> = [];
    // 基准点（下：旧图当前对齐位置；上：竣工图位置）
    for (const f of cmp.fiducials) {
      const newPt = w2s(f.asBuilt);
      if (inView(newPt, s, 60, 30)) items.push({ key: `nf-${f.id}`, x: newPt.x, y: newPt.y, cls: 'fid', text: `${f.id} ${f.label}` });
      const oldPt = w2s(applyAffine(activeRevision.affine, f.old));
      if (inView(oldPt, s, 60, 30)) items.push({ key: `of-${f.id}`, x: oldPt.x, y: oldPt.y, cls: 'fid old', text: `${f.id} 旧` });
    }
    // 同名参照标记
    for (const m of cmp.sharedMarkers) {
      // 世界坐标标注（左右两侧同一点位应重合）
      const pt = w2s({ x: m.x, y: m.y });
      if (inView(pt, s, 40, 20)) items.push({ key: `sm-${m.label}`, x: pt.x, y: pt.y, cls: 'same', text: m.label });
    }
    // 两处改动（新图位置）
    for (const ch of cmp.changes) {
      const pt = w2s(ch.newPos);
      if (inView(pt, s, 80, 30)) {
        items.push({
          key: `ch-${ch.id}`, x: pt.x, y: pt.y,
          cls: `chg${changesChecked[ch.id] ? ' done' : ''}`,
          text: ch.title,
          onClick: () => setChangesChecked((m) => ({ ...m, [ch.id]: !m[ch.id] })),
        });
      }
    }
    return items.map((it) => (
      <div
        key={it.key}
        className={`cmp-marker ${it.cls}${it.onClick ? ' pick' : ''}`}
        style={{ left: it.x, top: it.y }}
        onClick={it.onClick}
        data-testid={it.key}
      >
        <span className="tag">{it.text}</span>
      </div>
    ));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cam, viewSize, activeRevision.affine, changesChecked, showMarks]);

  // ------------------------------------------------------------- 面板数据
  const activeCpTable = useMemo(() => {
    const cp = activeRevision.controlPoints;
    return cp.map((p) => {
      const fitRes = fitResidual(activeRevision, p);
      const fid = cmp.fiducials.find((f) => f.id === p.fiducialId);
      return {
        ...p, label: fid?.label ?? '-', dist: Math.hypot(fitRes.dx, fitRes.dy),
        dx: fitRes.dx, dy: fitRes.dy,
        outlier: activeRevision.outliers.includes(p.fiducialId),
        suspect: activeRevision.suspects.includes(p.fiducialId),
      };
    });
  }, [activeRevision, cmp.fiducials]);

  const reviewPointWorld = activeSession.reviewPoint ? applyActive(activeSession.reviewPoint) : null;
  const valveOptions = activeId === 'old' ? oldD.valves : newD.valves;

  // ------------------------------------------------------------- 渲染
  return (
    <div className="cmp">
      <div className="cmp-toolbar">
        <button onClick={onExit} data-testid="exit-compare">← 双窗图册</button>
        <h1>双版核图 · 旧版平面图 vs 竣工图</h1>
        <div className="sep" />
        <div className="group">
          <button onClick={() => zoomTo(camRef.current.scale * 1.35)} data-testid="zoom-in">放大</button>
          <button onClick={() => zoomTo(camRef.current.scale / 1.35)} data-testid="zoom-out">缩小</button>
          <button onClick={() => setDividerScreenX(clamp(viewSize.w / 2, 0, viewSize.w))}>分界归中</button>
          <button onClick={() => centerOnWorld({ x: 3400, y: 3300 }, 0.3)}>全图</button>
        </div>
        <div className="sep" />
        <div className="layer-toggle">
          <button className={layers.base ? 'active' : ''} onClick={() => setLayers((l) => ({ ...l, base: !l.base }))}>底图</button>
          <button className={layers.pipes ? 'active' : ''} onClick={() => setLayers((l) => ({ ...l, pipes: !l.pipes }))}>管线层</button>
        </div>
        <button className={showMarks ? 'active' : ''} onClick={() => setShowMarks((v) => !v)}>标注</button>
        <div className="sep" />
        <span className="tag">相机 <b>{cam.scale.toFixed(2)}×</b> · 拖动帧p95 <b>{liveP95 > 0 ? liveP95.toFixed(1) : '—'}</b>ms</span>
      </div>

      <div className="cmp-main">
        <div className="cmp-stage">
          <div className="panel-head">
            <span className="title">叠图核验台</span>
            <span className={`chip ${activeId === 'old' ? 'old' : 'new'}`}>
              当前会审：{activeSession.title}
            </span>
            <span className="baseline-pill">{activeRevision.label}</span>
            <span className={`badge ${readiness.ready ? 'ready' : 'loading'}`}>
              {readiness.ready ? `两边可辨 L${readiness.level}` :
                `补细节 旧缺${readiness.oldMissing}/新缺${readiness.newMissing}`}
            </span>
          </div>
          <div
            className="cmp-canvas-wrap"
            ref={wrapRef}
            onWheel={onWheel}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onDoubleClick={(e) => {
              const rect = wrapRef.current!.getBoundingClientRect();
              const s = viewSizeRef.current;
              setCam((c) => clampCamera(zoomAt(c, 1.5, e.clientX - rect.left, e.clientY - rect.top, s.w, s.h),
                cmp.width, cmp.height, s.w, s.h));
              markSettle();
            }}
          >
            <DualTileView
              ref={detailRef}
              store={store}
              oldDrawingId={cmp.oldDrawingId}
              newDrawingId={cmp.newDrawingId}
              align={activeRevision.affine}
              cam={cam}
              dividerX={dividerWorldX}
              dragging={dragging}
              layers={layers}
              onFrame={() => metrics.markFrame('compare', performance.now())}
            />
            <div className="cmp-side-left"><span className="chip old">旧版平面图（扫描件）</span></div>
            <div className="cmp-side-right"><span className="chip new">竣工图（现场复核）</span></div>
            {markers}
            <div
              className="cmp-divider"
              style={{ left: dividerScreenX }}
              data-testid="divider"
              onPointerDown={onDividerDown}
              onPointerMove={onDividerMove}
              onPointerUp={onDividerUp}
              onPointerCancel={onDividerUp}
            >
              <div className="knob">⇔</div>
              <div className="lab">拖动分界</div>
            </div>
            <div className="cmp-hud">
              <span>{dragging ? '拖动中（旧版用粗级兜底）' : readiness.ready ? '两边细节可读' : '停手后补细节…'}</span>
              <span>分界 <b>{Math.round(dividerWorldX)}</b></span>
              <span>倍率 <b>{(cam.scale * 100).toFixed(0)}%</b></span>
            </div>
            {correctionMode && (
              <div className="cmp-toast" style={{ top: 'auto', bottom: 52, borderColor: '#e05d5d' }}>
                更正模式：在左半（旧版）点击“认错的基准标”位置，再点右侧对应基准标；选齐 ≥3 点后应用。
              </div>
            )}
            {fieldMode !== 'none' && (
              <div className="cmp-toast" style={{ top: 'auto', bottom: 52, borderColor: '#36c2a0' }}>
                现场复核：点击基准标中心即可落点（写入{fieldMode === 'old' ? '旧版会审' : '新会审'}基线）。
              </div>
            )}
            {toast && <div className="cmp-toast">{toast}</div>}
          </div>
        </div>

        <div className="cmp-side scroll">
          {/* 会审会话 */}
          <section>
            <h3>两种会审 · 各自钉住对齐基线</h3>
            {( ['old', 'new'] as SessionId[]).map((sid) => {
              const sess = sessions[sid];
              const rev = revisions.find((r) => r.id === sess.revisionId) ?? revisions[0];
              return (
                <div key={sid} className="sess-row" style={{ marginBottom: 6 }}>
                  <div className="row">
                    <button className={`btn-mini ${activeId === sid ? 'active' : ''}`} onClick={() => { setActiveId(sid); lastAnchorRef.current = performance.now(); }}>
                      {sid === 'old' ? '旧版会审' : '新会审'}
                    </button>
                    <span className={`chip ${sid === 'old' ? 'old' : 'new'}`}>{sess.title}</span>
                    <span className="rev">基线 {rev.label}</span>
                  </div>
                  <div className="row">
                    <span className="muted">回查点：<b style={{ color: 'var(--text)' }}>{sess.reviewValve || '未选'}</b></span>
                    {sid === 'old' && awaitingAdoption && (
                      <>
                        <button className="btn-mini good" onClick={() => adoptIntoOld()}>采用本次更正</button>
                        <button className="btn-mini" onClick={() => setAwaitingAdoption(false)}>保持旧基准</button>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
            {awaitingAdoption && (
              <div style={{ color: 'var(--warn)', fontSize: 11 }}>
                新会审已采用更正后的基线；旧版会审仍钉住 rev0——两种会审不混用对齐结果，历史确认依据保持不变。
              </div>
            )}
          </section>

          {/* 基准点与残差 */}
          <section>
            <h3>基准点（{activeRevision.label}）· 残差（世界px）</h3>
            <table className="cp-table">
              <thead><tr><th>点</th><th>旧(X,Y)</th><th>竣工</th><th>dx</th><th>dy</th><th>|r|</th></tr></thead>
              <tbody>
                {activeCpTable.map((r) => (
                  <tr key={r.fiducialId} className={r.outlier || r.suspect ? 'out' : 'in'} data-testid={`cp-${r.fiducialId}`}>
                    <td>{r.fiducialId} <span className="muted">{r.label}</span></td>
                    <td className="num">{Math.round(r.old.x)},{Math.round(r.old.y)}</td>
                    <td className="num">{Math.round(r.asBuilt.x)},{Math.round(r.asBuilt.y)}</td>
                    <td className="num">{r.dx.toFixed(1)}</td>
                    <td className="num">{r.dy.toFixed(1)}</td>
                    <td className="num">{r.outlier ? '剔除' : r.suspect ? `待核 ${r.dist.toFixed(0)}` : r.dist.toFixed(1)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="row" style={{ display: 'flex', gap: 4, marginTop: 6, flexWrap: 'wrap' }}>
              <button className="btn-mini" onClick={() => locateFiducial('F3')}>定位 F3</button>
              <button className={`btn-mini ${correctionMode ? 'active' : ''}`} onClick={() => setCorrectionMode((v) => !v)}>更正基准点</button>
              <button className="btn-mini" disabled={picks.length < 3} onClick={() => commitCorrection()}>
                应用更正({picks.length}/4)
              </button>
              <button className="btn-mini" onClick={() => setPicks([])}>清除取点</button>
            </div>
            <div className="row" style={{ display: 'flex', gap: 4, marginTop: 4, flexWrap: 'wrap' }}>
              <button className={`btn-mini ${fieldMode === 'new' ? 'active' : ''}`} onClick={() => setFieldMode((m) => m === 'new' ? 'none' : 'new')}>现场复核→新会审</button>
              <button className={`btn-mini ${fieldMode === 'old' ? 'active' : ''}`} onClick={() => setFieldMode((m) => m === 'old' ? 'none' : 'old')}>现场复核→旧会审</button>
            </div>
            {picks.length > 0 && (
              <div className="cmp-empty">已取：{picks.map((p) => `${p.fiducialId}(${Math.round(p.old.x)},${Math.round(p.old.y)})`).join('、')}</div>
            )}
          </section>

          {/* 两处改动 */}
          <section>
            <h3>两处真实改动（点击核对）</h3>
            <ul className="cmp-list">
              {cmp.changes.map((ch) => (
                <li key={ch.id} data-testid={`change-${ch.id}`}>
                  <span className="k">{changesChecked[ch.id] ? '✓' : '·'}</span>
                  <span className="v">{ch.title}</span>
                  <button className="btn-mini" style={{ marginLeft: 'auto' }} onClick={() => locateChange(ch)}>定位</button>
                  <button className="btn-mini" onClick={() => setChangesChecked((m) => ({ ...m, [ch.id]: !m[ch.id] }))}>
                    {changesChecked[ch.id] ? '撤销' : '已核对'}
                  </button>
                </li>
              ))}
            </ul>
          </section>

          {/* 同名标记 */}
          <section>
            <h3>同名参照标记（两版应重合）</h3>
            <ul className="cmp-list">
              {cmp.sharedMarkers.map((m) => (
                <li key={m.label} data-testid={`shared-${m.label}`}>
                  <span className="v">{m.label}</span>
                  <span className="k">@({m.x},{m.y})</span>
                  <button className="btn-mini" style={{ marginLeft: 'auto' }} onClick={() => locateShared(m)}>定位</button>
                </li>
              ))}
            </ul>
          </section>

          {/* 确认 */}
          <section>
            <h3>当前会审确认 · {activeSession.title}</h3>
            <div className="cmp-empty">
              回查点 <b style={{ color: 'var(--text)' }}>{activeSession.reviewValve || '未选'}</b>
              {reviewPointWorld && <> → 世界 ({Math.round(reviewPointWorld.x)}, {Math.round(reviewPointWorld.y)})</>}
              ；基线 <b style={{ color: 'var(--text)' }}>{activeRevision.label}</b>
              {activeRevision.outliers.length > 0 && <span style={{ color: 'var(--warn)' }}>（剔除 {activeRevision.outliers.join('、')}）</span>}
              {activeRevision.outliers.length === 0 && activeRevision.suspects.length > 0 && <span style={{ color: 'var(--warn)' }}>（待核对 {activeRevision.suspects.join('、')}）</span>}
            </div>
            <select data-testid="confirm-select" value={confirmValve} onChange={(e) => setConfirmValve(e.target.value)} style={{ width: '100%' }}>
              <option value="" disabled>选择/核对阀号…</option>
              {valveOptions.map((v) => <option key={v.id} value={v.id}>{v.id}（{v.x}, {v.y}）</option>)}
            </select>
            <button
              className="good"
              data-testid="confirm-btn"
              style={{ width: '100%', marginTop: 4 }}
              disabled={!readiness.ready || !confirmValve}
              onClick={() => confirm()}
              title={readiness.ready ? '' : '两边细节尚未补齐，禁止确认'}
            >确认阀号（{activeSession.title}）</button>
          </section>

          {/* 记录 */}
          <section className="cmp-records" style={{ borderBottom: 'none' }}>
            <h3>确认依据（记录）</h3>
            {records.length === 0 ? (
              <div className="cmp-empty">尚无确认。记录会绑定：会话 / 基线 / 采用与剔除的基准点 / 残差 / 世界坐标。</div>
            ) : (
              <table className="cp-table">
                <thead><tr><th>#</th><th>会审</th><th>阀号</th><th>基线</th><th>依据</th><th>世界</th></tr></thead>
                <tbody>
                  {records.map((r) => (
                    <tr key={r.id} data-testid={`record-${r.id}`}>
                      <td>{r.id}</td>
                      <td className={r.sessionId === 'old' ? 'rec-old' : 'rec-new'}>{r.sessionId === 'old' ? '旧' : '新'}</td>
                      <td><b>{r.valveId}</b></td>
                      <td>{r.baselineId}</td>
                      <td title={`采用 ${r.inliers.join(',')}；剔除 ${r.outliers.join(',') || '无'}；最大残差 ${r.maxResidualWorld}px`}>
                        {r.inliers.length}/{r.inliers.length + r.outliers.length} 点
                      </td>
                      <td className="num">{r.worldX},{r.worldY}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- 工具
function toPairs(cp: CompareFiducialPair[] | null): PointPair[] | null {
  if (!cp) return null;
  return cp.map((p) => ({ id: p.fiducialId, src: p.old, dst: p.asBuilt }));
}
function round2(v: number): number { return Math.round(v * 100) / 100; }

function maxPointDrift(a: Affine, b: Affine): number {
  let m = 0;
  for (const p of [{ x: 0, y: 0 }, { x: 12288, y: 0 }, { x: 0, y: 8192 }, { x: 12288, y: 8192 }]) {
    const pa = applyAffine(a, p);
    const pb = applyAffine(b, p);
    m = Math.max(m, Math.hypot(pa.x - pb.x, pa.y - pb.y));
  }
  return m;
}

function fitResidual(rev: BaselineRevision, p: CompareFiducialPair): { dx: number; dy: number } {
  const q = applyAffine(rev.affine, p.old);
  return { dx: q.x - p.asBuilt.x, dy: q.y - p.asBuilt.y };
}

function inView(pt: Point, s: { w: number; h: number }, dx = 40, dy = 24): boolean {
  return pt.x > -dx && pt.x < s.w + dx && pt.y > -dy && pt.y < s.h + dy;
}

function nearestFiducialImpl(p: Point, fiducials: CompareFiducial[], maxDist: number): CompareFiducial | null {
  let best: CompareFiducial | null = null;
  let bestD = maxDist;
  for (const f of fiducials) {
    const d = Math.hypot(f.old.x - p.x, f.old.y - p.y);
    if (d < bestD) { bestD = d; best = f; }
  }
  return best;
}

function nearestValveAt(p: Point, valves: Valve[], maxDist: number): Valve | null {
  let best: Valve | null = null;
  let bestD = maxDist;
  for (const v of valves) {
    const d = Math.hypot(v.x - p.x, v.y - p.y);
    if (d < bestD) { bestD = d; best = v; }
  }
  return best;
}
