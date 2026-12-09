import type { Affine, Point } from '../types';

// 双版核图的配准数学：旧扫描件像素 -> 竣工图世界像素的 6 参数仿射。
// 设计约束：
// - 只用用户确认的基准点拟合，不用“看上去更齐”的隐式微调；
// - 基准点里混着认错点时，按内点数识别，剔除后重拟合；
// - 每个会话钉住自己的基线版本，确认记录绑定当时的基线与残差。

export const IDENTITY: Affine = [1, 0, 0, 0, 1, 0];

export function applyAffine(m: Affine, p: Point): Point {
  return { x: m[0] * p.x + m[1] * p.y + m[2], y: m[3] * p.x + m[4] * p.y + m[5] };
}

export function invertAffine(m: Affine): Affine {
  const [a, b, c, d, e, f] = m;
  const det = a * e - b * d;
  if (Math.abs(det) < 1e-9) throw new Error('affine singular');
  return [
    e / det,
    -b / det,
    (b * f - c * e) / det,
    -d / det,
    a / det,
    (c * d - a * f) / det,
  ];
}

export function applyInv(m: Affine, p: Point): Point {
  return applyAffine(invertAffine(m), p);
}

export interface PointPair {
  id: string;
  src: Point; // 旧扫描件像素
  dst: Point; // 竣工图像素
}

/** 普通最小二乘仿射拟合（≥3 对点），解正规方程 */
export function fitAffine(pairs: PointPair[]): Affine | null {
  if (pairs.length < 3) return null;
  let Suu = 0, Suv = 0, Su = 0, Svv = 0, Sv = 0;
  let Sxx = 0, Sxy = 0, Sx = 0, Syx = 0, Syy = 0, Sy = 0;
  const n = pairs.length;
  for (const { src, dst } of pairs) {
    const { x: u, y: v } = src;
    Suu += u * u; Suv += u * v; Su += u; Svv += v * v; Sv += v;
    Sxx += u * dst.x; Sxy += v * dst.x; Sx += dst.x;
    Syx += u * dst.y; Syy += v * dst.y; Sy += dst.y;
  }
  const A: [number, number, number][] = [
    [Suu, Suv, Su],
    [Suv, Svv, Sv],
    [Su, Sv, n],
  ];
  const solve3 = (
    mat: [number, number, number][],
    b: [number, number, number],
  ): [number, number, number] | null => {
    const M = mat.map((row, i) => [row[0], row[1], row[2], b[i]]);
    for (let col = 0; col < 3; col++) {
      let piv = col;
      for (let r = col + 1; r < 3; r++) if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
      if (Math.abs(M[piv][col]) < 1e-12) return null;
      [M[col], M[piv]] = [M[piv], M[col]];
      const pv = M[col][col];
      for (let j = col; j < 4; j++) M[col][j] /= pv;
      for (let r = 0; r < 3; r++) {
        if (r === col) continue;
        const f = M[r][col];
        if (f === 0) continue;
        for (let j = col; j < 4; j++) M[r][j] -= f * M[col][j];
      }
    }
    return [M[0][3], M[1][3], M[2][3]];
  };
  const sx = solve3(A, [Sxx, Sxy, Sx]);
  const sy = solve3(A, [Syx, Syy, Sy]);
  if (!sx || !sy) return null;
  return [sx[0], sx[1], sx[2], sy[0], sy[1], sy[2]];
}

export interface FitResult {
  affine: Affine;
  inliers: string[];
  outliers: string[];
  residuals: Record<string, Point>;
  rms: number;
  maxResidual: number;
}

function residualsFor(aff: Affine, pairs: PointPair[]): Array<{ id: string; d: Point; dist: number }> {
  return pairs.map((p) => {
    const q = applyAffine(aff, p.src);
    const d = { x: q.x - p.dst.x, y: q.y - p.dst.y };
    return { id: p.id, d, dist: Math.hypot(d.x, d.y) };
  });
}

/** 仿射线性部分与“相似变换”的偏离：|log(σ1/σ2)|（0 表示各向同性） */
function similarityDeviation(m: Affine): number {
  const p = m[0] * m[0] + m[1] * m[1];
  const q = m[3] * m[3] + m[4] * m[4];
  const r = m[0] * m[3] + m[1] * m[4];
  const half = (p + q) / 2;
  const disc = Math.sqrt(((p - q) / 2) ** 2 + r * r);
  const s1 = Math.sqrt(Math.max(1e-12, half + disc));
  const s2 = Math.sqrt(Math.max(1e-12, half - disc));
  return Math.abs(Math.log(s1 / s2));
}

/**
 * 带“认错点”识别的鲁棒拟合。
 * 判据（按优先级）：
 * 1) 内点数（残差 ≤ tol）最多；
 * 2) 同内点数时，仿射越接近“相似变换（旋转+等比缩放）”越好——
 *    扫描件本质是整体旋转+轻微拉伸，认错点会让线性部分被扭曲，
 *    因此该先验能稳定识别 4 点里混入的那 1 个错点；
 * 3) 再比较被剔除点残差与拟合点均方残差。
 * 4 点含 1 个认错点时：正确三点的子集内点数为 3 且相似偏离最小，
 * 全 4 点子集内点数为 0，从而稳定选出正确模型。
 */
export function fitRobust(pairs: PointPair[], tol = 6): FitResult | null {
  if (pairs.length < 3) return null;
  const combosDrop = (arr: PointPair[], k: number, start = 0): PointPair[][] => {
    if (k === 0) return [[]];
    const out: PointPair[][] = [];
    for (let i = start; i <= arr.length - k; i++) {
      for (const rest of combosDrop(arr, k - 1, i + 1)) out.push([arr[i], ...rest]);
    }
    return out;
  };
  let best: { aff: Affine; inlierCount: number; simDev: number; droppedWorst: number; rms: number } | null = null;
  for (let drop = 0; drop <= Math.min(2, pairs.length - 3); drop++) {
    for (const dropped of combosDrop(pairs, drop)) {
      const used = pairs.filter((p) => !dropped.some((d) => d.id === p.id));
      const aff = fitAffine(used);
      if (!aff) continue;
      const res = residualsFor(aff, pairs);
      const inlierCount = res.filter((r) => r.dist <= tol).length;
      // 被用来拟合的点上的均方残差（评价“这个子集本身解释得好不好”）
      const usedRes = res.filter((r) => used.some((u) => u.id === r.id));
      const rms = Math.sqrt(usedRes.reduce((s, r) => s + r.dist * r.dist, 0) / Math.max(1, usedRes.length));
      // 被剔除的点在模型下的残差：越大说明“剔除它是对的”
      const droppedWorst = Math.max(0, ...res.filter((r) => !used.some((u) => u.id === r.id)).map((r) => r.dist));
      const simDev = similarityDeviation(aff);
      const better =
        !best ||
        inlierCount > best.inlierCount ||
        (inlierCount === best.inlierCount && simDev < best.simDev - 1e-9) ||
        (inlierCount === best.inlierCount && Math.abs(simDev - best.simDev) <= 1e-9 &&
          droppedWorst > best.droppedWorst + 1e-6) ||
        (inlierCount === best.inlierCount && Math.abs(simDev - best.simDev) <= 1e-9 &&
          Math.abs(droppedWorst - best.droppedWorst) <= 1e-6 && rms < best.rms - 1e-9);
      if (better) best = { aff, inlierCount, simDev, droppedWorst, rms };
    }
  }
  if (!best) return null;
  const res = residualsFor(best.aff, pairs);
  const inlierPairs = pairs.filter((p) => res.find((r) => r.id === p.id)!.dist <= tol);
  const affine = inlierPairs.length >= 3 ? (fitAffine(inlierPairs) ?? best.aff) : best.aff;
  const finalRes = residualsFor(affine, pairs);
  const residuals: Record<string, Point> = {};
  const inliers: string[] = [];
  const outliers: string[] = [];
  let sumSq = 0;
  let maxResidual = 0;
  for (const r of finalRes) {
    residuals[r.id] = r.d;
    // 3 点时无从判断谁是认错点，全部记为采用
    if (pairs.length > 3 && r.dist > tol) outliers.push(r.id);
    else {
      inliers.push(r.id);
      sumSq += r.dist * r.dist;
      maxResidual = Math.max(maxResidual, r.dist);
    }
  }
  return {
    affine,
    inliers,
    outliers,
    residuals,
    rms: Math.sqrt(sumSq / Math.max(1, inliers.length)),
    maxResidual,
  };
}

export function worldToScreen(
  cam: { x: number; y: number; scale: number },
  viewW: number,
  viewH: number,
  p: Point,
): Point {
  return {
    x: (p.x - cam.x) * cam.scale + viewW / 2,
    y: (p.y - cam.y) * cam.scale + viewH / 2,
  };
}

/** 屏幕坐标（相对画布左上）→ 旧扫描件像素 */
export function screenToOld(
  m: Affine,
  cam: { x: number; y: number; scale: number },
  viewW: number,
  viewH: number,
  sx: number,
  sy: number,
): Point {
  const wx = cam.x + (sx - viewW / 2) / cam.scale;
  const wy = cam.y + (sy - viewH / 2) / cam.scale;
  return applyInv(m, { x: wx, y: wy });
}
