import type { LayerVis, Manifest } from '../types';

// 多尺度瓦片的统一加载/缓存层：
// - 高优先级队列（局部窗）优先于低优先级（总览），并发 6
// - LRU 上限约束解码内存；命中同步可取，未命中先由上层绘制祖先瓦片兜底
// - 代际令牌（generation）使跨图后旧图的在途请求不会污染新画面

export interface TileRequest {
  drawingId: string;
  layer: 'base' | 'pipes';
  level: number;
  tx: number;
  ty: number;
  format: string;
}

export interface ReadyTile {
  img: HTMLImageElement;
  bytes: number;
}

interface QueuedJob {
  req: TileRequest;
  run: () => void;
}

const MAX_ENTRIES = 72; // 72 × 512²×4B ≈ 72MiB 解码上限；双版核图同时挂两张图，压缩上限以控峰值
const GLOBAL_CONCURRENCY = 6; // Chromium 单 HTTP/1.1 主机连接上限
const LO_MAX_INFLIGHT = 2; // 总览（低优先级）最多占 2 条连接，始终给局部窗预留 4 条

export class TileStore {
  readonly cache = new Map<string, ReadyTile>();
  private readonly inflight = new Map<string, Promise<ReadyTile>>();
  private readonly hi: Array<QueuedJob> = [];
  private readonly lo: Array<QueuedJob> = [];
  private running = 0;
  private loRunning = 0;
  // 局部窗锚定后置位：总览让出全部连接，直到局部窗高优先级队列排空
  private loHold = false;
  // cache-bust 令牌：非空时拼到瓦片 URL，绕过浏览器进程内内存缓存（演练冷取数用）
  private bust = '';
  readonly stats = { loaded: 0, bytes: 0, hits: 0, misses: 0, evictions: 0, failed: 0, cancelled: 0 };
  private settleListeners: Array<() => void> = [];

  constructor(public readonly manifest: Manifest, private readonly base = '/tiles') {}

  key(r: TileRequest): string {
    return `${r.drawingId}/${r.layer}/${r.level}/${r.tx}_${r.ty}.${r.format}`;
  }

  url(r: TileRequest): string {
    const base = `${this.base}/${this.key(r)}`;
    return this.bust ? `${base}?cb=${this.bust}` : base;
  }

  /** 设置 cache-bust 令牌（每次换新值都会强制走网络，绕过内存/磁盘缓存） */
  setCacheBust(token: string): void {
    this.bust = token;
  }

  /** 同步命中（渲染路径使用，绝不返回 Promise 阻塞绘制） */
  cached(r: TileRequest): ReadyTile | undefined {
    const k = this.key(r);
    const t = this.cache.get(k);
    if (t) {
      this.cache.delete(k);
      this.cache.set(k, t); // LRU 触达
      this.stats.hits++;
    }
    return t;
  }

  /** 异步取瓦片；hi=true 进入局部窗优先队列 */
  get(r: TileRequest, hi: boolean): Promise<ReadyTile> {
    const k = this.key(r);
    const hit = this.cache.get(k);
    if (hit) return Promise.resolve(hit);
    const job = this.inflight.get(k);
    if (job) return job;
    const p = new Promise<ReadyTile>((resolve, reject) => {
      const job: QueuedJob = {
        req: r,
        run: () => this.execute(r, k, hi).then(resolve, reject),
      };
      (hi ? this.hi : this.lo).push(job);
      this.kick();
    });
    this.inflight.set(k, p);
    return p;
  }

  /** 取消仍在排队（未发出）的请求；已在途的请求不可撤销 */
  cancelQueued(predicate: (r: TileRequest) => boolean): number {
    const drop = (q: QueuedJob[]) => {
      const kept: QueuedJob[] = [];
      let n = 0;
      for (const j of q) {
        if (predicate(j.req)) {
          n++;
          this.inflight.delete(this.key(j.req));
        } else kept.push(j);
      }
      q.length = 0;
      q.push(...kept);
      return n;
    };
    const n = drop(this.hi) + drop(this.lo);
    this.stats.cancelled += n;
    return n;
  }

  /** 清空已解码缓存（演练用于制造冷启动/未到齐窗口；LRU 正常运行时不调用） */
  clearCache(): void {
    this.cache.clear();
  }

  /** 当前在途请求数（含排队与传输中） */
  get inflightCount(): number {
    return this.inflight.size;
  }

  /** 每个 settle 通知一次（用于就绪探测与重绘） */
  onSettle(fn: () => void): () => void {
    this.settleListeners.push(fn);
    return () => {
      this.settleListeners = this.settleListeners.filter((f) => f !== fn);
    };
  }

  /**
   * 手动触发一次“本帧有新瓦片”的通知。
   * 供画布在同步命中缓存后补绘该层使用——同步命中不会走 execute()，
   * 若只依赖 settle 通知，交错的两层各自命中时可能永久缺一层。
   */
  bump(): void {
    for (const fn of this.settleListeners) fn();
  }

  /** 局部窗锚定：暂停派发总览请求，让局部窗独占连接直到其队列排空（总览有祖先瓦片兜底） */
  holdLowPriority(): void {
    this.loHold = true;
    // 仅清掉总览（lo）排队任务，在途的自然完成；局部窗（hi）任务不受影响
    for (const j of this.lo) this.inflight.delete(this.key(j.req));
    this.lo.length = 0;
  }

  private kick(): void {
    // 先服务局部窗（hi），再按限流补充总览（lo）
    while (this.running < GLOBAL_CONCURRENCY && this.hi.length > 0) {
      const task = this.hi.shift()!;
      this.running++;
      task.run();
    }
    // 局部窗队列已排空，恢复总览调度
    if (this.hi.length === 0) this.loHold = false;
    if (this.loHold) return;
    while (
      this.running < GLOBAL_CONCURRENCY &&
      this.loRunning < LO_MAX_INFLIGHT &&
      this.lo.length > 0
    ) {
      const task = this.lo.shift()!;
      this.running++;
      this.loRunning++;
      task.run();
    }
  }

  private async execute(r: TileRequest, k: string, hi: boolean): Promise<ReadyTile> {
    try {
      const img = new Image();
      img.decoding = 'async';
      img.src = this.url(r);
      await img.decode().catch(() => {
        if (!img.complete) throw new Error('decode failed');
      });
      const bytes = this.encodedBytes(k) ?? Math.round(img.naturalWidth * img.naturalHeight * 0.25);
      const tile: ReadyTile = { img, bytes };
      this.cache.set(k, tile);
      this.stats.loaded++;
      this.stats.bytes += bytes;
      this.evictIfNeeded();
      return tile;
    } catch (err) {
      this.stats.failed++;
      throw err;
    } finally {
      this.inflight.delete(k);
      this.running--;
      if (!hi) this.loRunning--;
      this.kick();
      for (const fn of this.settleListeners) fn();
    }
  }

  private encodedBytes(k: string): number | null {
    // 同源 Resource Timing 含 transferSize；cache-bust 后 URL 带查询串，按前缀匹配
    const prefix = `${this.base}/${k}`;
    const entries = performance.getEntriesByType('resource')
      .filter((e) => e.name.startsWith(prefix)) as PerformanceResourceTiming[];
    const last = entries[entries.length - 1];
    if (last && last.transferSize > 0) return last.transferSize;
    return null;
  }

  private evictIfNeeded(): void {
    while (this.cache.size > MAX_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
      this.stats.evictions++;
    }
  }
}

/** 计算某相机视口下需要的瓦片（用于局部窗“可辨认”就绪探测） */
export function requiredTiles(
  manifest: Manifest,
  drawingId: string,
  camera: { x: number; y: number; scale: number },
  layers: LayerVis,
  viewW: number,
  viewH: number,
  levelOverride?: number,
): TileRequest[] {
  const drawing = manifest.drawings.find((d) => d.id === drawingId);
  if (!drawing) return [];
  const level = levelOverride ?? chooseLevel(camera.scale, manifest.levels);
  const layerInfo = Object.fromEntries(drawing.layers.map((l) => [l.id, l]));
  const worldTile = manifest.tileSize * 2 ** level;
  const x0 = camera.x - viewW / 2 / camera.scale;
  const x1 = camera.x + viewW / 2 / camera.scale;
  const y0 = camera.y - viewH / 2 / camera.scale;
  const y1 = camera.y + viewH / 2 / camera.scale;
  const tx0 = Math.max(0, Math.floor(x0 / worldTile));
  const tx1 = Math.min(drawing.layers[0].levels[level].cols - 1, Math.floor(x1 / worldTile));
  const ty0 = Math.max(0, Math.floor(y0 / worldTile));
  const ty1 = Math.min(drawing.layers[0].levels[level].rows - 1, Math.floor(y1 / worldTile));
  const out: TileRequest[] = [];
  for (const layer of ['base', 'pipes'] as const) {
    if (!layers[layer]) continue;
    const fmt = layerInfo[layer].format;
    for (let ty = ty0; ty <= ty1; ty++) {
      for (let tx = tx0; tx <= tx1; tx++) {
        out.push({ drawingId, layer, level, tx, ty, format: fmt });
      }
    }
  }
  return out;
}

export function chooseLevel(scale: number, levelCount: number): number {
  return Math.min(levelCount - 1, Math.max(0, Math.round(Math.log2(1 / scale))));
}
