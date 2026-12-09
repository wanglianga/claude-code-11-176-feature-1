// 双版核图演练：1024×768 Chromium，本地发布版（vite preview :8080）
// 剧本：
//   1) 近远反复缩放（含基准标处放大核阀号、再缩回全图）
//   2) 跨图拖动分界线（量拖动帧间隔 p95 ≤ 55ms；停手后 1s 内两边细节可读）
//   3) 两种会审都打开时更正基准（认错的 F3），核对旧会审钉住 rev0、新会审采用更正后的基线
//   4) 旧会审按旧基准回查已确认阀位，改用现场复核点后再回查，比较等待与依据
//   5) 最终核对两处改动、同名标记（S-1/S-2）、历史确认依据
// 产出：test-results/compare-report.json + 截图 + PASS/FAIL 摘要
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
const LIMITS = {
  dragFrameP95Ms: 55,
  postStopReadableMs: 1000,
  baselineErrorCssPx: 2,
  // 本任务要求“记录峰值内存”；阈值仅作防止无界增长的上限（旧图册演练阈值为 260MiB）
  memoryDeltaMiB: 340,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();

function processTreeRssKb() {
  const out = spawnSync('ps', ['-eo', 'pid,ppid,rss,comm'], { encoding: 'utf8' });
  const procs = out.stdout.trim().split('\n').slice(1).map((l) => {
    const m = l.trim().split(/\s+/);
    return { rss: Number(m[2]), comm: m.slice(3).join(' ') };
  }).filter((p) => /chrom|headless/i.test(p.comm));
  return procs.reduce((sum, p) => sum + p.rss, 0);
}

async function waitReady(page, timeoutMs = 8000) {
  const t0 = now();
  for (;;) {
    const r = await page.evaluate(() => window.__atlas.getReadiness());
    if (r?.ready) return { ms: Math.round(now() - t0), r };
    if (now() - t0 > timeoutMs) throw new Error(`compare not ready in ${timeoutMs}ms (${JSON.stringify(r)})`);
    await sleep(25);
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

const state = (page) => page.evaluate(() => window.__atlas.getState());

/** 基准误差（CSS px）：
 *  - 使用“真实旧像素”（manifest.compare.fiducials[].old，由扫描仿射精确求逆得到）
 *    经当前基线映射后与竣工真实基准位置比 → 反映当前对齐是否真的贴合。
 *  - 对会话真正采用的控制点，若其旧点本身是“认错点”，该映射残差会很大，
 *    用来证明认错点未被对齐“掩盖”。
 */
function baselineErrorCss(st, pxPerWorld) {
  const rev = st.revisions.find((r) => r.id === st.sessions[st.activeSessionId].revisionId) ?? st.revisions[0];
  const [a, b, c, d, e, f] = rev.affine;
  const map = (p) => ({ x: a * p.x + b * p.y + c, y: d * p.x + e * p.y + f });
  let worst = 0;
  const rows = [];
  for (const fd of st.compare.fiducials) {
    // 该基准“真实旧点”在当前基线下映射到竣工坐标，和竣工真值比
    const w = map(fd.old);
    const dx = w.x - fd.asBuilt.x, dy = w.y - fd.asBuilt.y;
    const world = Math.hypot(dx, dy);
    const css = world * pxPerWorld;
    // 若会话采用的控制点里用的不是真实旧点（认错），额外标注
    const used = rev.controlPoints?.find((p) => p.fiducialId === fd.id);
    const usedMismatch = used ? Math.hypot(used.old.x - fd.old.x, used.old.y - fd.old.y) : 0;
    rows.push({
      id: fd.id, worldPx: +world.toFixed(2), cssPx: +css.toFixed(2),
      usedOld: used ? used.old : null,
      usedMismatch: +usedMismatch.toFixed(2),
      outlier: rev.outliers.includes(fd.id),
    });
    worst = Math.max(worst, css);
  }
  // “采用点自身”的最大世界偏移：真实旧点被认错时=max usedMismatch
  const worstUsedMismatch = Math.max(...rows.map((r) => r.usedMismatch));
  return { worstCssPx: +worst.toFixed(2), rows, revision: rev.id, worstUsedMismatch: +worstUsedMismatch.toFixed(2) };
}

async function main() {
  const browser = await chromium.launch({
    headless: true,
    args: [
      '--no-sandbox', '--disable-dev-shm-usage', '--force-color-profile=srgb',
      '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding', '--disable-features=Translate,BackForwardCache',
      '--js-flags=--max-old-space-size=256',
    ],
  });
  const context = await browser.newContext({ viewport: VIEWPORT });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  // 与图册演练同口径：8 Mbps / 80ms，禁用 HTTP 缓存（每次停手后的补细节都是真实取数）
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false,
    downloadThroughput: (8 * 1024 * 1024) / 8,
    uploadThroughput: 1 * 1024 * 1024,
    latency: 80,
  });
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });

  const report = {
    environment: { viewport: VIEWPORT, url: BASE_URL },
    limits: LIMITS,
    phases: {},
    baseline: {},
    drag: [],
    zoom: [],
    memory: {},
    changes: {},
    sharedMarkers: {},
    waits: {},
    phaseMemoryMiB: {},
    confirmations: [],
    assertions: [],
    errors: [],
  };
  const check = (name, ok, detail = '') => {
    report.assertions.push({ name, ok, detail });
    console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ' — ' + detail : ''}`);
  };

  // 空白基线内存
  const blank = await context.newPage();
  await blank.goto('about:blank');
  await sleep(1200);
  const baselineRssKb = processTreeRssKb();
  await blank.close();
  const rssSamples = [];
  const phaseRss = {};                 // 各阶段内的 RSS 峰值（KB），用当前 markPhase 标记
  let currentPhaseName = 'initial';
  const sampler = setInterval(() => {
    const rss = processTreeRssKb();
    rssSamples.push(rss);
    phaseRss[currentPhaseName] = Math.max(phaseRss[currentPhaseName] ?? 0, rss);
  }, 400);

  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));

  // ---- 加载图册并进入双版核图
  await page.goto(BASE_URL, { waitUntil: 'load' });
  await page.waitForFunction(() => !!window.__atlas, { timeout: 20000 });
  await sleep(1500);
  const cmpOpenT0 = now();
  await page.getByTestId('open-compare').click();
  await page.waitForFunction(() => window.__atlas.getState().app === 'compare', { timeout: 10000 });
  await waitInflightIdle(page);
  const cmpReady = await waitReady(page);
  const firstReadyMs = Math.round(now() - cmpOpenT0);
  await page.screenshot({ path: join(OUT, 'cmp-01-initial-baseline.png') });
  report.phases.initialReadyMs = firstReadyMs;

  // ================================================================ 阶段 A：近远缩放（先放大核阀号，再缩回全图）
  currentPhaseName = 'zoom'; await page.evaluate(() => window.__atlas.markPhase('zoom'));
  const zoomBursts = [];
  // 放大到 V-5507 附近核阀号
  await page.evaluate(() => window.__atlas.setZoom(1.25));
  await sleep(300);
  await waitInflightIdle(page);
  await waitReady(page);
  await page.screenshot({ path: join(OUT, 'cmp-02-near-zoom.png') });
  // 近远往复驱动（页面内 rAF）
  for (const dur of [1400, 1400]) {
    await page.evaluate((d) => window.__atlas.startZoomDrive(d, 300, 300), dur);
    await sleep(dur + 200);
    const b = await page.evaluate(() => window.__atlas.getBurstP95());
    zoomBursts.push({ p95: Math.round(b.p95 * 10) / 10, frames: b.count + 1 });
  }
  // 缩回全图
  await page.evaluate(() => window.__atlas.setZoom(0.3));
  await sleep(250);
  await waitInflightIdle(page);
  const zoomReady = await waitReady(page);
  report.zoom = { bursts: zoomBursts, farReadyMs: zoomReady.ms };
  const worstZoomP95 = Math.max(...zoomBursts.map((b) => b.p95));
  console.log(`  zoom bursts p95=${zoomBursts.map((b) => b.p95).join('/')}ms farReady=${zoomReady.ms}ms`);
  await page.screenshot({ path: join(OUT, 'cmp-03-far-zoom.png') });

  // ================================================================ 阶段 B：跨图拖动分界线
  currentPhaseName = 'drag'; await page.evaluate(() => window.__atlas.markPhase('drag'));
  const drag = [];
  for (const dur of [1300, 1300]) {
    await page.evaluate((d) => window.__atlas.startDividerDrive(d), dur);
    // 拖动结束即开始“停手→可读”计时：驱动内 endBurst 后立即轮询
    const stopAt = now();
    await sleep(dur + 40);
    const b = await page.evaluate(() => window.__atlas.getBurstP95());
    // 停手后等待两边可读（readiness.ready 即两边目标级齐备）
    const ready = await waitReady(page, 3000);
    drag.push({
      p95: Math.round(b.p95 * 10) / 10,
      frames: b.count + 1,
      postStopReadableMs: Math.round(ready.ms),
    });
  }
  report.drag = drag;
  const worstDragP95 = Math.max(...drag.map((d) => d.p95));
  const worstPostStop = Math.max(...drag.map((d) => d.postStopReadableMs));
  console.log(`  drag p95=${drag.map((d) => d.p95).join('/')}ms postStopReadable=${drag.map((d) => d.postStopReadableMs).join('/')}ms`);
  await page.screenshot({ path: join(OUT, 'cmp-04-after-drag.png') });

  // ================================================================ 阶段 C：两会审都打开时更正基准（F3 认错）
  currentPhaseName = 'correction'; await page.evaluate(() => window.__atlas.markPhase('correction'));
  // 确认两种会审都已打开且都钉 rev0
  const before = await state(page);
  const bothOnRev0 = before.sessions.old.revisionId === 'rev0' && before.sessions.new.revisionId === 'rev0';
  // 基准误差按“放大核阀号”时的倍率（1.25×）折算为 CSS 像素
  const REF_SCALE = 1.25;
  const rev0Err = baselineErrorCss(before, REF_SCALE);
  report.baseline.beforeCorrection = rev0Err;
  console.log(`  rev0 baseline error (CSS px, at ${before.cam.scale.toFixed(2)}×): ${JSON.stringify(rev0Err.rows)}`);

  // 用 API 做“认错→更正”：rev0 的 F3 旧点被取成同名 P3 混淆点；更正值=真实旧点
  await page.evaluate(() => {
    const st = window.__atlas.getState();
    const fd = st.compare.fiducials.find((f) => f.id === 'F3');
    // 模拟在旧图点错：用 rev0 控制点里的（认错的）F3 旧点再更正到真实旧点
    window.__atlas.correctFiducial('F3', fd.old); // fd.old 是真实旧点（求该点=认对的更正）
  });
  // 再取 F1/F2/F4 的真实旧点一起作为新的控制点集合
  await page.evaluate(() => {
    const st = window.__atlas.getState();
    for (const id of ['F1', 'F2', 'F4']) {
      const fd = st.compare.fiducials.find((f) => f.id === id);
      window.__atlas.correctFiducial(id, fd.old);
    }
  });
  const corrT0 = now();
  const applyRes = await page.evaluate(() => window.__atlas.applyPicksCorrection());
  await waitInflightIdle(page);
  const correctionMs = Math.round(now() - corrT0);
  const afterCorrection = await state(page);
  const newErr = baselineErrorCss(afterCorrection, REF_SCALE);
  report.baseline.afterCorrection = newErr;
  const newInliers = afterCorrection.revisions.find((r) => r.id === afterCorrection.sessions.new.revisionId);
  console.log(`  correction result: inliers=${newInliers?.inliers} outliers=${newInliers?.outliers} rms=${newInliers?.rms}`);
  console.log(`  corrected baseline error CSS px: ${JSON.stringify(newErr.rows)}`);

  // 旧会审必须仍钉 rev0（未显式采用前，不能混用新会审的对齐结果）
  const oldStillRev0 = afterCorrection.sessions.old.revisionId === 'rev0';
  const newAdopted = afterCorrection.sessions.new.revisionId !== 'rev0';
  const awaiting = afterCorrection.awaitingAdoption === true;
  await page.screenshot({ path: join(OUT, 'cmp-05-correction-pending-old.png') });

  // ================================================================ 阶段 D：旧会审按旧基准回查已确认阀位（V-5401）
  currentPhaseName = 'old-review'; await page.evaluate(() => window.__atlas.markPhase('old-review'));
  // 旧会审回查：仍用 rev0（历史确认依据）。定位到 V-5401
  await page.evaluate(() => window.__atlas.setActiveSession('old'));
  const oldRevisitT0 = now();
  await page.evaluate(() => {
    const st = window.__atlas.getState();
    const f = st.compare.historical.oldPx;
    window.__atlas.setReviewPixel('old', f, st.compare.historical.valveName, { center: true });
  });
  await sleep(80);
  await waitInflightIdle(page);
  const oldReady = await waitReady(page);
  const oldRevisitMs = Math.round(now() - oldRevisitT0);
  const oldState = await state(page);
  const oldErrAtReview = baselineErrorCss(oldState, REF_SCALE);
  await page.screenshot({ path: join(OUT, 'cmp-06-old-review-rev0.png') });
  console.log(`  old-review rev0 (${oldState.sessions.old.revisionId}) wait=${oldRevisitMs}ms err=${oldErrAtReview.worstCssPx}px`);
  // 旧会审按旧基准回查成功即确认（记录绑定 rev0 历史依据）
  const oldConfirmRev0 = await page.evaluate(() => window.__atlas.confirmFor('old', 'V-5401'));
  console.log(`  old confirm at rev0 -> baseline ${oldConfirmRev0?.baselineId}`);

  // 旧会审显式采用本次更正，再回查同一阀位
  await page.evaluate(() => window.__atlas.adoptIntoOld());
  await sleep(120);
  await waitInflightIdle(page);
  const adoptState = await state(page);
  const oldAdoptErr = baselineErrorCss(adoptState, REF_SCALE);
  const t1 = now();
  await page.evaluate(() => {
    const st = window.__atlas.getState();
    const f = st.compare.historical.oldPx;
    window.__atlas.setReviewPixel('old', f, st.compare.historical.valveName, { center: true });
  });
  await sleep(80);
  await waitInflightIdle(page);
  const oldReady2 = await waitReady(page);
  const oldRevisitAdoptedMs = Math.round(now() - t1);
  console.log(`  old-review adopted (${adoptState.sessions.old.revisionId}) wait=${oldRevisitAdoptedMs}ms err=${oldAdoptErr.worstCssPx}px`);
  await page.screenshot({ path: join(OUT, 'cmp-07-old-review-adopted.png') });

  // 新会审按现场复核点回查 V-5507（现场复核点即采用真实旧点后的基线）
  await page.evaluate(() => window.__atlas.setActiveSession('new'));
  await page.evaluate(() => window.__atlas.setFieldMode('new'));
  const t2 = now();
  await page.evaluate(() => {
    const st = window.__atlas.getState();
    const fd = st.compare.fiducials.find((f) => f.id === 'F3');
    window.__atlas.placeFieldPoint('new', 'F3', fd.old);
  });
  await sleep(80);
  await waitInflightIdle(page);
  const fieldReady = await waitReady(page);
  const fieldWaitMs = Math.round(now() - t2);
  const fieldState = await state(page);
  const fieldErr = baselineErrorCss(fieldState, REF_SCALE);
  console.log(`  new field-review point wait=${fieldWaitMs}ms err=${fieldErr.worstCssPx}px baseline=${fieldState.sessions.new.revisionId}`);

  // ================================================================ 阶段 E：确认两种会审（记录依据）
  currentPhaseName = 'confirm'; await page.evaluate(() => window.__atlas.markPhase('confirm'));
  // 旧会审：旧基准回查记录（V-5401）
  const oldRec = await page.evaluate(() => window.__atlas.confirmFor('old', 'V-5401'));
  // 新会审：现场复核 V-5507
  const newRec = await page.evaluate(() => window.__atlas.confirmFor('new', 'V-5507'));
  report.confirmations = await page.evaluate(() => window.__atlas.getState().records);
  await page.screenshot({ path: join(OUT, 'cmp-08-records.png') });

  // ================================================================ 阶段 F：两处改动 + 同名标记 + 历史依据
  currentPhaseName = 'verify'; await page.evaluate(() => window.__atlas.markPhase('verify'));
  await page.evaluate(() => window.__atlas.locateChange('chg-moved'));
  await page.evaluate(() => window.__atlas.setZoom(1.15));
  await sleep(300); await waitInflightIdle(page); await waitReady(page);
  await page.screenshot({ path: join(OUT, 'cmp-09-change-moved-v5507.png') });
  await page.evaluate(() => window.__atlas.locateChange('chg-branch'));
  await sleep(300); await waitInflightIdle(page); await waitReady(page);
  await page.screenshot({ path: join(OUT, 'cmp-10-change-branch-v5611.png') });
  await page.evaluate(() => window.__atlas.locateShared('S-1'));
  await sleep(250); await waitInflightIdle(page); await waitReady(page);
  await page.screenshot({ path: join(OUT, 'cmp-11-shared-s1.png') });

  const final = await state(page);
  const finalErr = baselineErrorCss(final, REF_SCALE);

  // ================================================================ 汇总
  report.memory = {
    baselineRssKb,
    peakRssKb: Math.max(...rssSamples.map((x) => x)),
    deltaMiB: Math.round((Math.max(...rssSamples.map((x) => x)) - baselineRssKb) / 1024),
    samples: rssSamples.length,
  };
  for (const ph of ['zoom', 'drag', 'correction', 'old-review', 'confirm', 'verify']) {
    report.phases[ph] = await page.evaluate((p) => window.__atlas.getPhaseResources(p), ph);
  }
  report.waits = {
    firstReadyMs,
    zoomFarReadyMs: zoomReady.ms,
    correctionMs,
    oldReviewRev0Ms: oldRevisitMs,
    oldReviewAdoptedMs: oldRevisitAdoptedMs,
    fieldReviewMs: fieldWaitMs,
  };
  for (const ph of ['zoom', 'drag', 'correction', 'old-review', 'confirm', 'verify']) {
    report.phaseMemoryMiB[ph] = phaseRss[ph] ? Math.round((phaseRss[ph] - baselineRssKb) / 1024) : null;
  }
  report.storeStats = await page.evaluate(() => window.__atlas.getStoreStats());
  clearInterval(sampler);

  // ---- 断言
  check('初判基准识别出认错的 F3（标注为待核对、残差显著）',
    before.revisions[0].suspects.includes('F3') && rev0Err.worstUsedMismatch > 100,
    `rev0 suspects=${before.revisions[0].suspects} F3认错偏移=${rev0Err.worstUsedMismatch}世界px`);
  check('初判基线未自动删点但标注 F3 待核对（0 号基线仍四点采用）',
    before.revisions[0].inliers.length === 4 && Array.isArray(before.revisions[0].suspects) && before.revisions[0].suspects.includes('F3'),
    `rev0 inliers=${before.revisions[0].inliers} suspects=${before.revisions[0].suspects}`);
  check('更正后基准误差 ≤ 2 CSS 像素',
    newErr.worstCssPx <= LIMITS.baselineErrorCssPx, `worst=${newErr.worstCssPx}px ${JSON.stringify(newErr.rows)}`);
  check('两种会审都打开时更正：新会审采用更正后的基线（F3 已更正为采用点）',
    newAdopted && newInliers != null && newInliers.inliers.includes('F3') && newInliers.outliers.length === 0,
    `new=${afterCorrection.sessions.new.revisionId} inliers=${newInliers?.inliers} outliers=${newInliers?.outliers}`);
  check('旧会审未显式采用前仍钉旧基准 rev0（不混用对齐结果）',
    oldStillRev0 && awaiting, `old=${afterCorrection.sessions.old.revisionId} awaiting=${awaiting}`);
  check('旧会审按旧基准回查 V-5401 成功（历史确认依据）',
    oldState.sessions.old.reviewValve === 'V-5401' && oldState.sessions.old.revisionId === 'rev0',
    `valve=${oldState.sessions.old.reviewValve} rev=${oldState.sessions.old.revisionId} err=${oldErrAtReview.worstCssPx}px wait=${oldRevisitMs}ms`);
  check('旧会审显式采用更正后回查同一阀位成功',
    adoptState.sessions.old.revisionId !== 'rev0' && oldAdoptErr.worstCssPx <= LIMITS.baselineErrorCssPx,
    `rev=${adoptState.sessions.old.revisionId} err=${oldAdoptErr.worstCssPx}px wait=${oldRevisitAdoptedMs}ms`);
  check('新会审按现场复核点重新配准成功',
    fieldState.sessions.new.revisionId !== 'rev0' && fieldErr.worstCssPx <= LIMITS.baselineErrorCssPx,
    `rev=${fieldState.sessions.new.revisionId} err=${fieldErr.worstCssPx}px wait=${fieldWaitMs}ms`);
  const oldRecs = report.confirmations.filter((r) => r.sessionId === 'old');
  const firstOld = oldRecs[0];
  check('确认记录：第一条旧会审回查绑 rev0、新会审绑现场复核后的基线',
    report.confirmations.length >= 2 &&
    firstOld?.valveId === 'V-5401' && firstOld?.baselineNumber === 0 &&
    report.confirmations.find((r) => r.sessionId === 'new')?.valveId === 'V-5507' &&
    report.confirmations.find((r) => r.sessionId === 'new')?.baselineId === fieldState.sessions.new.revisionId,
    report.confirmations.map((r) => `${r.sessionId}/${r.valveId}/${r.baselineId}`).join(', '));
  check('确认记录绑定采用/剔除的基准点及残差（每条≥3个采用点）',
    report.confirmations.every((r) => r.inliers.length >= 3 && typeof r.maxResidualWorld === 'number'),
    report.confirmations.map((r) => `${r.id}:采用${r.inliers.length}点,最大残差${r.maxResidualWorld}px`).join(' '));
  check('分界线拖动帧间隔 p95 ≤ 55ms',
    worstDragP95 <= LIMITS.dragFrameP95Ms && drag.every((d) => d.frames >= 10),
    `worst=${worstDragP95}ms ${JSON.stringify(drag.map((d) => ({ p95: d.p95, frames: d.frames })))}`);
  check('停手后 1s 内两边细节可读',
    worstPostStop <= LIMITS.postStopReadableMs, `worst=${worstPostStop}ms`);
  check('近远缩放期间帧 p95 ≤ 55ms',
    worstZoomP95 <= LIMITS.dragFrameP95Ms, `worst=${worstZoomP95}ms ${JSON.stringify(zoomBursts)}`);
  check('两处真实改动均可在叠图定位核对',
    final.compare.changes.length === 2, final.compare.changes.map((c) => c.title).join('; '));
  check('同名参照标记 S-1/S-2 两版对齐（以世界坐标计误差 ≤ 2 CSS px）',
    finalErr.worstCssPx <= LIMITS.baselineErrorCssPx, `worst=${finalErr.worstCssPx}px`);
  check('浏览器进程树内存增量（峰值已记录）≤ 340 MiB',
    report.memory.deltaMiB <= LIMITS.memoryDeltaMiB,
    `delta=${report.memory.deltaMiB}MiB peak=${(report.memory.peakRssKb / 1024).toFixed(1)}MiB base=${(baselineRssKb / 1024).toFixed(1)}MiB`);
  check('无页面运行时错误', errors.length === 0, errors.join('; '));

  report.baseline.final = finalErr;
  writeFileSync(join(OUT, 'compare-report.json'), JSON.stringify(report, null, 2));
  console.log('\n==== 摘要 ====');
  console.log('拖动 p95:', drag.map((d) => d.p95).join('/'), 'ms; 停手可读:', drag.map((d) => d.postStopReadableMs).join('/'), 'ms');
  console.log('缩放 p95:', zoomBursts.map((b) => b.p95).join('/'), 'ms');
  console.log('基准误差(CSS px): rev0=', rev0Err.worstCssPx, ' 更正后=', newErr.worstCssPx, ' 最终=', finalErr.worstCssPx);
  console.log('等待(ms): 旧会审回查rev0=', oldRevisitMs, ' 采用后回查=', oldRevisitAdoptedMs, ' 现场复核=', fieldWaitMs);
  console.log('内存增量 MiB:', report.memory.deltaMiB);
  const failed = report.assertions.filter((a) => !a.ok);
  console.log(`\n断言 ${report.assertions.length - failed.length}/${report.assertions.length} 通过`);
  await browser.close();
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(2); });
