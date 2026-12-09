// 与 public/tiles/manifest.json 对应的类型定义
export interface Valve {
  id: string;
  name: string;
  x: number;
  y: number;
  labelDx: number;
  labelDy: number;
}

export interface LevelInfo {
  level: number;
  width: number;
  height: number;
  scale: number; // 0 级像素 / 当前级像素
  cols: number;
  rows: number;
}

export interface LayerInfo {
  id: 'base' | 'pipes';
  name: string;
  format: string;
  levels: LevelInfo[];
}

export interface DrawingInfo {
  id: string;
  title: string;
  seed: number;
  width: number;
  height: number;
  layers: LayerInfo[];
  valves: Valve[];
}

export interface DrillPosition {
  key: string;
  drawingId: string;
  valveId: string;
}

export interface Manifest {
  width: number;
  height: number;
  tileSize: number;
  levels: number;
  pipeFormat: string;
  sharedValveNames: string[];
  closePair: { drawingId: string; valves: string[]; distancePx: number };
  drill: DrillPosition[];
  drawings: DrawingInfo[];
  /** 双版核图（旧版扫描件 vs 竣工图）元数据；旧版图册页面不使用 */
  compare?: CompareInfo;
}

export interface Point {
  x: number;
  y: number;
}

export interface CompareFiducial {
  id: string;
  label: string;
  asBuilt: Point;
  old: Point;
  note?: string;
}

export interface CompareFiducialPair {
  fiducialId: string;
  old: Point; // 旧扫描件像素
  asBuilt: Point; // 竣工图像素
}

export interface CompareInfo {
  pairId: string;
  width: number;
  height: number;
  oldDrawingId: string;
  newDrawingId: string;
  fiducials: CompareFiducial[];
  initialAlignment: {
    label: string;
    controlPoints: CompareFiducialPair[];
    trueAffine: [number, number, number, number, number, number];
  };
  trueAffine: [number, number, number, number, number, number];
  changes: CompareChange[];
  sharedMarkers: Array<{ label: string; x: number; y: number }>;
  historical: { sessionTitle: string; valveName: string; oldPx: Point };
  drill: { nearZoom: number; midZoom: number };
}

export interface CompareChange {
  id: string;
  type: string;
  title: string;
  valveName: string;
  oldPos?: Point;
  newPos: Point;
  from?: Point;
  to?: Point;
}

/** 仿射矩阵：x' = a*x + b*y + c，y' = d*x + e*y + f（旧扫描件像素 -> 竣工图世界像素） */
export type Affine = [number, number, number, number, number, number];

export interface Camera {
  x: number; // 视口中心，0 级世界像素
  y: number;
  scale: number; // 屏幕像素 / 世界像素
}

export type LayerVis = Record<'base' | 'pipes', boolean>;

export interface Confirmation {
  id: string;
  at: number;
  phase: string;
  drawingId: string;
  drawingTitle: string;
  valveId: string;
  mode: 'fixed' | 'follow';
  layers: LayerVis;
  scale: number;
  worldX: number;
  worldY: number;
  latencyMs: number | null; // 从选定/锚定到可辨认的耗时
}

export interface DetailAnchor {
  drawingId: string;
  x: number;
  y: number;
  targetValveId: string | null;
  fixed: boolean;
  anchoredAt: number;
}
