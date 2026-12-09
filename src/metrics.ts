// 性能与资源度量：帧间隔、分阶段资源请求、就绪耗时
// 数据同时供界面自检与 Playwright 演练读取（window.__atlas.getMetrics）

export interface ResourceBucket {
  requests: number;
  bytes: number;
  tileRequests: number;
  tileBytes: number;
}

export interface PhaseMark {
  name: string;
  at: number;
}

export type Panel = 'overview' | 'detail' | 'compare';

class Metrics {
  private frames: Record<Panel, number[]> = { overview: [], detail: [], compare: [] };
  private burstFrames: Record<Panel, number[]> = { overview: [], detail: [], compare: [] };
  private inBurst = false;
  // 最近一次连续交互窗口的 p95（与演练同口径），供 HUD 显示，避免空闲间隙污染
  private lastBurstP95: Record<Panel, number> = { overview: 0, detail: 0, compare: 0 };
  private phases: PhaseMark[] = [];
  private resourceEntries: PerformanceResourceTiming[] = [];
  private longTasks: PerformanceEntry[] = [];
  private started = false;

  start(): void {
    if (this.started) return;
    this.started = true;
    const po = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        this.resourceEntries.push(e as PerformanceResourceTiming);
      }
    });
    po.observe({ type: 'resource', buffered: true });
    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) this.longTasks.push(e);
      }).observe({ entryTypes: ['longtask'] });
    } catch {
      // 个别内核不支持 longtask
    }
  }

  /** 连续交互窗口：只统计该窗口内的画面更新，避免截图/等待间隙污染 p95 */
  beginBurst(panel: Panel = 'overview'): void {
    this.inBurst = true;
    // 清空上一窗口，保证窗口内只含本次连续交互的帧
    this.burstFrames[panel] = [];
    this.activeBurstPanel = panel;
  }
  endBurst(panel: Panel = this.activeBurstPanel): void {
    this.inBurst = false;
    this.lastBurstP95[panel] = Metrics.p95Of(this.burstFrames[panel]).p95;
  }

  private activeBurstPanel: Panel = 'overview';

  getLastBurstP95(panel: Panel): number {
    return this.lastBurstP95[panel];
  }

  markFrame(panel: Panel, ts: number): void {
    this.frames[panel].push(ts);
    // 连续交互窗口只统计被驱动的那一窗的帧，避免其他窗偶发重绘造成跨窗大间隔
    if (this.inBurst && panel === this.activeBurstPanel) this.burstFrames[panel].push(ts);
  }

  markPhase(name: string): void {
    this.phases.push({ name, at: performance.now() });
  }

  static p95Of(ts: number[]): { p95: number; count: number; intervals: number[] } {
    const intervals: number[] = [];
    for (let i = 1; i < ts.length; i++) intervals.push(ts[i] - ts[i - 1]);
    intervals.sort((a, b) => a - b);
    if (intervals.length === 0) return { p95: 0, count: 0, intervals };
    const idx = Math.min(intervals.length - 1, Math.ceil(0.95 * intervals.length) - 1);
    return { p95: intervals[idx], count: intervals.length, intervals };
  }

  /** 连续交互时段内相邻实际画面更新间隔的 p95（毫秒） */
  burstIntervalP95(panel: Panel) {
    return Metrics.p95Of(this.burstFrames[panel]);
  }

  /** 活跃交互窗口内相邻实际画面更新间隔的 p95（毫秒） */
  frameIntervalP95(panel: Panel, since: number, until = performance.now()): {
    p95: number; count: number; intervals: number[];
  } {
    const ts = this.frames[panel].filter((t) => t >= since && t <= until);
    return Metrics.p95Of(ts);
  }

  private entryBytes(e: PerformanceResourceTiming): number {
    // 缓存命中时 transferSize 可能为 0，回退到编码/解码体大小
    return e.transferSize || e.encodedBodySize || e.decodedBodySize || 0;
  }

  /** 某阶段（markPhase 之后到下一个 mark 之前）的资源统计 */
  resourcesInPhase(phaseName: string): ResourceBucket & { name: string } {
    const idx = this.phases.findIndex((p) => p.name === phaseName);
    if (idx < 0) return { name: phaseName, requests: 0, bytes: 0, tileRequests: 0, tileBytes: 0 };
    const start = this.phases[idx].at;
    const end = idx + 1 < this.phases.length ? this.phases[idx + 1].at : Infinity;
    const bucket: ResourceBucket = { requests: 0, bytes: 0, tileRequests: 0, tileBytes: 0 };
    for (const e of this.resourceEntries) {
      if (e.startTime < start || e.startTime >= end) continue;
      const b = this.entryBytes(e);
      bucket.requests++;
      bucket.bytes += b;
      if (e.name.includes('/tiles/')) {
        bucket.tileRequests++;
        bucket.tileBytes += b;
      }
    }
    return { name: phaseName, ...bucket };
  }

  allPhases(): string[] {
    return this.phases.map((p) => p.name);
  }

  snapshot() {
    return {
      phases: this.phases.map((p) => ({ ...p })),
      longTasks: this.longTasks.map((e) => ({ start: Math.round(e.startTime), dur: Math.round(e.duration) })),
      frameCounts: {
        overview: this.frames.overview.length,
        detail: this.frames.detail.length,
        compare: this.frames.compare.length,
      },
      resources: this.resourceEntries.map((e) => ({
        name: e.name.split('/').slice(-2).join('/'),
        start: Math.round(e.startTime),
        duration: Math.round(e.duration),
        bytes: this.entryBytes(e),
        tile: e.name.includes('/tiles/'),
      })),
    };
  }

  reset(): void {
    this.frames = { overview: [], detail: [], compare: [] };
    this.burstFrames = { overview: [], detail: [], compare: [] };
    this.lastBurstP95 = { overview: 0, detail: 0, compare: 0 };
    this.phases = [];
  }
}

export const metrics = new Metrics();
