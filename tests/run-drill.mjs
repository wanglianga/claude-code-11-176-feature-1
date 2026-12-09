// 泵站图册演练：1024×768 Chromium，下行 8 Mbps、RTT 80ms
// 流程：同区域三个紧邻位置 -> 跨图边缘（含一次“局部未到齐即跨图”）-> 回查首个位置
// 产出：test-results/drill-report.json + 截图 + 控制台 PASS/FAIL 摘要
import { chromium } from 'playwright';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'test-results');
mkdirSync(OUT, { recursive: true });

const BASE_URL = process.env.ATLAS_URL ?? 'http://127.0.0.1:8080';
const VIEWPORT = { width: 1024, height: 768 };
const THROTTLE = {
  downloadThroughput: (8 * 1024 * 1024) / 8, // 8 Mbps -> 1 MiB/s
  uploadThroughput: 1 * 1024 * 1024,
  latency: 80,
};
const LIMITS = { frameP95Ms: 50, detailReadyMs: 1500, memoryDeltaMiB: 260 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();
const p95 = (xs) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)];
};

function processTreeRssKb() {
  // 统计 Chromium 进程树常驻内存（RSS, KB）
  const out = spawnSync('ps', ['-eo', 'pid,ppid,rss,comm'], { encoding: 'utf8' });
  const procs = out.stdout.trim().split('\n').slice(1).map((l) => {
    const m = l.trim().split(/\s+/);
    return { pid: Number(m[0]), ppid: Number(m[1]), rss: Number(m[2]), comm: m.slice(3).join(' ') };
  }).filter((p) => /chrom|headless/i.test(p.comm));
  return procs.reduce((sum, p) => sum + p.rss, 0);
}

async function waitReady(page, timeoutMs = 8000) {
  const t0 = now();
  for (;;) {
    const r = await page.evaluate(() => {
      const s = window.__atlas.getState();
      return { readiness: window.__atlas.getReadiness(), latencyMs: s.latencyMs, state: s };
    });
    if (r.readiness?.ready) return { ms: now() - t0, latencyMs: r.latencyMs, state: r.state };
    if (now() - t0 > timeoutMs) throw new Error(`detail not ready in ${timeoutMs}ms (missing=${r.readiness?.missing})`);
    await sleep(25);
  }
}

// 页面内细粒度观察：在瓦片到齐前确认按钮是否持续锁定（无 CDP 往返误差）
async function observeLockUntilReady(page, timeoutMs = 6000) {
  return page.evaluate((timeout) => new Promise((resolve) => {
    const t0 = performance.now();
    let sawDisabled = false;
    let firstReady = null;
    const timer = setInterval(() => {
      const r = window.__atlas.getReadiness();
      const btn = document.querySelector('[data-testid="confirm-btn"]');
      if (btn?.disabled) sawDisabled = true;
      if (r.ready && firstReady === null) firstReady = performance.now() - t0;
      if (firstReady !== null || performance.now() - t0 > timeout) {
        clearInterval(timer);
        resolve({ sawDisabled, readyMs: firstReady });
      }
    }, 16);
  }), timeoutMs);
}

async function anchorAndTime(page, drawingId, valveId, label) {
  await page.evaluate(({ d, v }) => window.__atlas.anchorValve(d, v), { d: drawingId, v: valveId });
  const wall = now();
  const res = await waitReady(page);
  const entry = {
    label, drawingId, valveId,
    wallMs: Math.round(now() - wall),
    appLatencyMs: Math.round(res.latencyMs ?? res.ms),
  };
  console.log(`  anchor ${label} ${drawingId}/${valveId}: wall=${entry.wallMs}ms app=${entry.appLatencyMs}ms`);
  return entry;
}

// 总览持续交互（缩放+平移）：在页面内以 rAF 派发真实 wheel/pointer 事件，
// 保证事件节奏与显示器帧一致，应用每个 rAF 产生一次实际画面更新。
// 测量前先排空在途请求并给 GC/解码沉降，确保窗口内只有连续交互本身。
async function overviewInteraction(page, durationMs, label) {
  await waitInflightIdle(page);
  await sleep(250);
  await page.evaluate((d) => window.__atlas.startOverviewDrive(d), durationMs);
  await sleep(durationMs + 150);
  const r = await page.evaluate(() => window.__atlas.getBurstP95('overview'));
  return { phase: label, p95: Math.round(r.p95 * 10) / 10, frames: r.count + 1, intervals: r.intervals };
}

// 等待 React 状态提交后再读取（16ms 轮询，避免 80ms 级“未到齐”窗口被漏采）
async function stateWhen(page, predicate, timeoutMs = 5000) {
  const t0 = now();
  for (;;) {
    const s = await page.evaluate(() => window.__atlas.getState());
    if (predicate(s)) return s;
    if (now() - t0 > timeoutMs) throw new Error('stateWhen timeout: ' + predicate.toString().slice(0, 80));
    await sleep(16);
  }
}

async function waitInflightIdle(page, timeoutMs = 12000) {
  const t0 = now();
  for (;;) {
    const n = await page.evaluate(() => window.__atlas.getInflight());
    if (n === 0) return;
    if (now() - t0 > timeoutMs) throw new Error('inflight never idled');
    await sleep(100);
  }
}

async function main() {
  const browser = await chromium.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--force-color-profile=srgb',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-features=Translate,BackForwardCache',
      // 容器 cgroup 内存上限 1.5GiB：限制 V8 堆，让 GC 在触及 cgroup 前平滑回收
      '--js-flags=--max-old-space-size=256',
    ],
  });
  const context = await browser.newContext({ viewport: VIEWPORT });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false,
    downloadThroughput: THROTTLE.downloadThroughput,
    uploadThroughput: THROTTLE.uploadThroughput,
    latency: THROTTLE.latency,
  });
  // 禁用 HTTP 缓存：保证每次锚定都真实经过 8Mbps/80ms 链路，
  // “未到齐”窗口与首次/回查耗时都是冷取数结果，而不是内存/磁盘缓存瞬时命中
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });

  // ---- 空白页基线（同浏览器、同视口尺寸、同节流条件）
  const blank = await context.newPage();
  await blank.setViewportSize(VIEWPORT);
  await blank.goto('about:blank');
  await sleep(1500);
  const baselineRssKb = processTreeRssKb();
  const baselineHeap = await blank.evaluate(() => performance.memory?.usedJSHeapSize ?? 0).catch(() => 0);
  await blank.close();

  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const rssSamples = [];
  const sampler = setInterval(() => rssSamples.push({ t: Math.round(now()), rssKb: processTreeRssKb() }), 500);

  const report = {
    environment: {
      viewport: VIEWPORT,
      network: { downMbps: 8, rttMs: 80 },
      userAgent: await page.evaluate(() => navigator.userAgent),
    },
    limits: LIMITS,
    baseline: { rssKb: baselineRssKb, heapBytes: baselineHeap },
    anchors: [],
    frameBursts: [],
    crossDrawingWhilePending: null,
    resources: {},
    confirmations: [],
    memory: {},
    screenshots: [],
    assertions: [],
    errors,
  };
  const check = (name, ok, detail = '') => {
    report.assertions.push({ name, ok, detail });
    console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ' — ' + detail : ''}`);
  };

  // ---- 装载
  await page.goto(BASE_URL, { waitUntil: 'load' });
  await page.waitForFunction(() => !!window.__atlas, { timeout: 15000 });
  await sleep(2000); // 初始金字塔瓦片预热
  await waitInflightIdle(page); // 等启动流量排空，避免与首次局部锚点争抢连接
  report.screenshots.push('01-overview-loaded.png');
  await page.screenshot({ path: join(OUT, '01-overview-loaded.png') });

  // ================= 阶段 1：同区域三个紧邻位置 =================
  await page.evaluate((p) => window.__atlas.markPhase(p), 'close-range');
  const p1 = await anchorAndTime(page, 'drawing-a', 'V-1101', 'P1-紧邻点1');
  report.anchors.push(p1);
  const burst1 = await overviewInteraction(page, 1200, 'close-range/P1');
  report.frameBursts.push(burst1);
  await page.screenshot({ path: join(OUT, '02-p1-v1101-fixed.png') });

  // 首次确认：固定窗中的原阀号 V-1101
  await page.getByTestId('confirm-select').selectOption('V-1101');
  await page.getByTestId('confirm-btn').click();
  await page.waitForSelector('[data-testid="record-C001"]', { timeout: 3000 });

  const p2 = await anchorAndTime(page, 'drawing-a', 'V-1102', 'P2-紧邻点2');
  report.anchors.push(p2);
  const burst2 = await overviewInteraction(page, 1000, 'close-range/P2');
  report.frameBursts.push(burst2);
  await page.screenshot({ path: join(OUT, '03-p2-v1102-close-pair.png') });

  const p3 = await anchorAndTime(page, 'drawing-a', 'V-1103', 'P3-紧邻点3');
  report.anchors.push(p3);
  const burst3 = await overviewInteraction(page, 800, 'close-range/P3');
  report.frameBursts.push(burst3);

  // ================= 阶段 2：跨图（局部画面尚未到齐时即切换总览） =================
  await page.evaluate((p) => window.__atlas.markPhase(p), 'cross-drawing');
  // 换新 cache-bust 令牌 + 清解码缓存：强制后续瓦片真实经过 8Mbps/80ms 链路
  const coldFetch = async () => page.evaluate(() => {
    window.__atlas.setCacheBust(`cb-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    window.__atlas.clearTileCache();
  });
  await coldFetch();
  await page.evaluate(() => window.__atlas.anchorValve('drawing-a', 'V-1101'));
  // 只等锚点提交；锚点提交时确认按钮即被重置为锁定（readiness.ready=false）
  const preSwitch = await stateWhen(page, (s) => s.anchor?.targetValveId === 'V-1101');
  const lockedBeforeSwitch = await page.getByTestId('confirm-btn').isDisabled();
  await page.evaluate(() => window.__atlas.switchDrawing('drawing-b'));
  await sleep(400);
  const pendingState = await page.evaluate(() => window.__atlas.getState());
  report.crossDrawingWhilePending = {
    overviewDrawingId: pendingState.overviewDrawingId,
    detailDrawingId: pendingState.anchor?.drawingId,
    detailFixed: pendingState.anchor?.fixed,
    detailReadyBeforeSwitch: preSwitch.readiness?.ready,
    detailReadyAfterSwitch400ms: pendingState.readiness?.ready,
  };
  await page.screenshot({ path: join(OUT, '04-cross-fixed-keeps-original.png') });
  check('跨图时固定局部窗仍核原图 drawing-a',
    pendingState.overviewDrawingId === 'drawing-b' && pendingState.anchor?.drawingId === 'drawing-a',
    JSON.stringify(report.crossDrawingWhilePending));
  check('跨图前局部未到齐、确认按钮已锁定',
    lockedBeforeSwitch === true && preSwitch.readiness?.ready === false,
    `disabled=${lockedBeforeSwitch}`);

  // 明确让局部跟随到新图；新令牌强制新图阀号冷取，在到齐前不可确认
  await coldFetch();
  await page.evaluate(() => window.__atlas.setFollow(true));
  await page.evaluate(() => window.__atlas.anchorValve('drawing-b', 'V-2048'));
  await stateWhen(page, (s) => s.anchor?.drawingId === 'drawing-b');
  // 页面内 16ms 细粒度观察整个未到齐→到齐过程
  const lockObs = await observeLockUntilReady(page);
  check('新图阀号可辨认前确认按钮保持锁定', lockObs.sawDisabled === true,
    `sawDisabled=${lockObs.sawDisabled} readyMs=${lockObs.readyMs}`);
  const followInfo = await waitReady(page);
  const p4 = {
    label: 'P4-跨图边缘同名阀', drawingId: 'drawing-b', valveId: 'V-2048',
    wallMs: Math.round(followInfo.ms),
    appLatencyMs: Math.round(followInfo.latencyMs ?? followInfo.ms),
  };
  report.anchors.push(p4);
  console.log(`  anchor ${p4.label}: wall=${p4.wallMs}ms app=${p4.appLatencyMs}ms`);
  const burst4 = await overviewInteraction(page, 1000, 'cross-drawing/P4');
  report.frameBursts.push(burst4);
  await page.screenshot({ path: join(OUT, '05-p4-b-v2048-follow.png') });

  await page.getByTestId('confirm-select').selectOption('V-2048');
  await page.getByTestId('confirm-btn').click();
  await page.waitForSelector('[data-testid="record-C002"]', { timeout: 3000 });

  // 换层：只看管线层，可见细节与确认记录中的图层字段对应
  await page.evaluate(() => window.__atlas.setDetailLayers({ base: false, pipes: true }));
  await sleep(700);
  await page.screenshot({ path: join(OUT, '06-b-pipes-only.png') });
  const pipesOnlyState = await page.evaluate(() => window.__atlas.getState());
  check('换层后局部仅管线层可见',
    pipesOnlyState.detailLayers.pipes === true && pipesOnlyState.detailLayers.base === false);
  await page.evaluate(() => window.__atlas.setDetailLayers({ base: true, pipes: true }));

  // ================= 阶段 3：回查第一个位置 =================
  await page.evaluate((p) => window.__atlas.markPhase(p), 'revisit');
  await page.evaluate(() => window.__atlas.setFollow(false));
  await page.evaluate(() => window.__atlas.switchDrawing('drawing-a'));
  await coldFetch(); // 回查按真实冷取数计时（绕过内存缓存）
  const revisit = await anchorAndTime(page, 'drawing-a', 'V-1101', 'REVISIT-回查P1');
  report.anchors.push(revisit);
  const burst5 = await overviewInteraction(page, 900, 'revisit/P1');
  report.frameBursts.push(burst5);
  await page.screenshot({ path: join(OUT, '07-revisit-v1101.png') });

  // ---- 汇总数据
  const finalState = await page.evaluate(() => window.__atlas.getState());
  report.confirmations = finalState.records;
  report.memory = {
    peakRssKb: Math.max(...rssSamples.map((s) => s.rssKb)),
    baselineRssKb,
    deltaMiB: Math.round((Math.max(...rssSamples.map((s) => s.rssKb)) - baselineRssKb) / 1024),
    heapBytes: await page.evaluate(() => performance.memory?.usedJSHeapSize ?? 0).catch(() => 0),
    baselineHeapBytes: baselineHeap,
    samples: rssSamples.length,
  };
  for (const phase of ['close-range', 'cross-drawing', 'revisit']) {
    report.resources[phase] = await page.evaluate(
      (p) => window.__atlas.getPhaseResources(p), phase,
    );
  }
  report.storeStats = await page.evaluate(() => window.__atlas.getStoreStats());
  report.longTasks = (await page.evaluate(() => window.__atlas.getResourceEntries())).longTasks;
  clearInterval(sampler);

  // ---- 断言
  check('确认记录共 2 条且阀号/图纸正确',
    report.confirmations.length === 2 &&
    report.confirmations[0].valveId === 'V-1101' && report.confirmations[0].drawingId === 'drawing-a' &&
    report.confirmations[1].valveId === 'V-2048' && report.confirmations[1].drawingId === 'drawing-b',
    report.confirmations.map((r) => `${r.drawingId}/${r.valveId}(${r.mode})`).join(', '));
  check('第一条确认以固定模式记录', report.confirmations[0]?.mode === 'fixed');
  check('第二条确认以跟随模式记录', report.confirmations[1]?.mode === 'follow');
  check('回查定位回原图 drawing-a 的 V-1101',
    finalState.anchor.drawingId === 'drawing-a' && finalState.anchor.targetValveId === 'V-1101');

  const worstP95 = Math.max(...report.frameBursts.map((b) => b.p95));
  const minFrames = Math.min(...report.frameBursts.map((b) => b.frames));
  check('总览连续交互期画面更新间隔 p95 ≤ 50ms',
    worstP95 <= LIMITS.frameP95Ms && minFrames >= 10,
    `worst=${worstP95}ms bursts=${JSON.stringify(report.frameBursts.map((b) => ({ phase: b.phase, p95: b.p95, frames: b.frames })))}`);

  const worstDetail = Math.max(...report.anchors.map((a) => a.appLatencyMs));
  const firstVisit = report.anchors.find((a) => a.label.startsWith('P1'));
  const revisitEntry = report.anchors.find((a) => a.label.startsWith('REVISIT'));
  check('局部选定→可辨认 ≤ 1500ms', worstDetail <= LIMITS.detailReadyMs,
    `worst=${worstDetail}ms 首次=${firstVisit?.appLatencyMs}ms 回查=${revisitEntry?.appLatencyMs}ms`);
  check('两窗在同一会话同时达标（单次演练内同时采集帧 p95 与局部耗时）',
    worstP95 <= LIMITS.frameP95Ms && worstDetail <= LIMITS.detailReadyMs);
  check('浏览器进程树常驻内存增量 ≤ 260 MiB',
    report.memory.deltaMiB <= LIMITS.memoryDeltaMiB,
    `delta=${report.memory.deltaMiB}MiB peak=${(report.memory.peakRssKb / 1024).toFixed(1)}MiB base=${(baselineRssKb / 1024).toFixed(1)}MiB`);
  check('无页面运行时错误', errors.length === 0, errors.join('; '));

  writeFileSync(join(OUT, 'drill-report.json'), JSON.stringify(report, null, 2));
  console.log('\n==== 摘要 ====');
  console.log('帧 burst p95(ms):', report.frameBursts.map((b) => `${b.phase}=${b.p95}(${b.frames}帧)`).join(', '));
  console.log('局部耗时(ms):', report.anchors.map((a) => `${a.label}=${a.appLatencyMs}`).join(', '));
  console.log('资源:', JSON.stringify(report.resources, null, 1));
  console.log('内存增量 MiB:', report.memory.deltaMiB);
  const failed = report.assertions.filter((a) => !a.ok);
  console.log(`\n断言 ${report.assertions.length - failed.length}/${report.assertions.length} 通过`);
  await browser.close();
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
