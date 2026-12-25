#!/usr/bin/env node
/**
 * 端到端冒烟测试：用无头 Chrome 把应用真的跑一遍，再用 ffprobe 核对压出来的文件。
 * 只看界面文字是不够的——输出分辨率算错、码率没压住这类问题，只有核对产物才发现得了。
 *
 * 用法：
 *   npm run smoke                                   # 临时起一个开发服务器来测，跑完自动关掉
 *   npm run smoke -- --url=http://localhost:4173/   # 测一个已经在跑的地址（比如 npm run preview）
 *   可选：--chrome=<Chrome 可执行文件路径>   --keep（保留临时目录，方便看截图）
 *
 * 依赖：本机的 Google Chrome 和 ffmpeg（没有 libx265 时跳过 HEVC 样片）。
 *
 * 检查界面时不只看文字：读 .file 卡片上的 class 和 hidden 属性（进度条藏没藏、箭头显示没显示），
 * 缩略图读 <img> 的原始宽高（确认横竖和旋转方向），主题读 <html> 上的 data-theme。
 * 改界面时尽量保住这些“钩子”：.file-name、.file-size、.file-meta > span、.file-detail .is-changed、
 * .file-notes、.progress、.file-status、.file-actions > *、.preset / .preset-label、.file-poster-image。
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name, fallback) => {
  const hit = process.argv.slice(2).find((item) => item.startsWith(`${name}=`));
  return hit ? hit.slice(name.length + 1) : fallback;
};
const keep = process.argv.includes('--keep');
const chrome = arg('--chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];

function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  | ${detail}` : ''}`);
}

async function waitFor(fn, { timeout = 30000, interval = 100, label = '条件' } = {}) {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - start > timeout) throw new Error(`等待超时：${label}`);
    await sleep(interval);
  }
}

// ---------- 造样片 ----------

function ffmpeg(args) {
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
}

const ffmpegHasEncoder = (name) => execFileSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' }).includes(` ${name} `);

/**
 * 给 MP4 的视频轨道写入“顺时针旋转 90°”的显示矩阵，模拟手机拍的竖屏视频。
 * 本机的 ffmpeg 7.1 没有输出用的 -display_rotation，所以直接改文件：tkhd 盒子的结尾依次是
 * 显示矩阵 36 字节、宽 4 字节、高 4 字节。
 */
function addRotationMetadata(source, target) {
  const data = readFileSync(source);
  const boxes = (start, end) => {
    const found = [];
    let pos = start;
    while (pos + 8 <= end) {
      let size = data.readUInt32BE(pos);
      const type = data.toString('latin1', pos + 4, pos + 8);
      let header = 8;
      if (size === 1) {
        size = Number(data.readBigUInt64BE(pos + 8));
        header = 16;
      } else if (size === 0) {
        size = end - pos;
      }
      found.push({ type, pos, size, header });
      pos += size;
    }
    return found;
  };

  let patched = 0;
  for (const moov of boxes(0, data.length).filter((box) => box.type === 'moov')) {
    for (const trak of boxes(moov.pos + moov.header, moov.pos + moov.size).filter((box) => box.type === 'trak')) {
      const children = boxes(trak.pos + trak.header, trak.pos + trak.size);
      const tkhd = children.find((box) => box.type === 'tkhd');
      const mdia = children.find((box) => box.type === 'mdia');
      const hdlr = mdia && boxes(mdia.pos + mdia.header, mdia.pos + mdia.size).find((box) => box.type === 'hdlr');
      if (!tkhd || !hdlr || data.toString('latin1', hdlr.pos + hdlr.header + 8, hdlr.pos + hdlr.header + 12) !== 'vide') continue;
      // 3x3 矩阵，每格是 16.16 定点数；这一组是顺时针 90°
      [0, 65536, 0, -65536, 0, 0, 0, 0, 1 << 30].forEach((value, index) => data.writeInt32BE(value, tkhd.pos + tkhd.size - 44 + index * 4));
      patched += 1;
    }
  }
  if (patched !== 1) throw new Error(`给 ${source} 写旋转信息时找到了 ${patched} 条视频轨道，预期恰好 1 条`);
  writeFileSync(target, data);
}

function makeFixtures(mediaDir) {
  const out = (name) => path.join(mediaDir, name);
  const tone = (frequency, rate = 48000) => ['-f', 'lavfi', '-i', `sine=frequency=${frequency}:sample_rate=${rate}`];
  const x264 = ['-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p'];
  const aac = ['-c:a', 'aac', '-movflags', '+faststart'];

  ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30', ...tone(440), '-t', '10', ...x264, '-b:v', '12M', '-maxrate', '16M', '-b:a', '192k', ...aac, out('sample_1080p.mp4')]);
  ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=720x1280:rate=60', ...tone(660), '-t', '8', ...x264, '-b:v', '8M', '-maxrate', '12M', '-b:a', '128k', ...aac, out('sample_portrait_60fps.mp4')]);
  ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24', ...tone(330, 44100), '-t', '8', ...x264, '-b:v', '250k', '-b:a', '64k', ...aac, out('sample_small.mp4')]);
  ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30', ...tone(440), '-t', '60', ...x264, '-b:v', '5M', '-maxrate', '7M', '-b:a', '128k', ...aac, out('sample_long_60s.mp4')]);
  addRotationMetadata(out('sample_1080p.mp4'), out('sample_rotated.mp4'));
  writeFileSync(out('notvideo.mp4'), 'this is not a video');
  // 没有音轨的视频
  ffmpeg(['-i', out('sample_1080p.mp4'), '-c', 'copy', '-an', '-movflags', '+faststart', out('sample_noaudio.mp4')]);

  // HEVC：手机拍的视频多半是这个编码，拿来确认能解、能压成 H.264
  if (ffmpegHasEncoder('libx265')) {
    ffmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', ...tone(440), '-t', '6',
      '-c:v', 'libx265', '-preset', 'veryfast', '-b:v', '5M', '-x265-params', 'log-level=error', '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1',
      '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', out('sample_hevc.mp4'),
    ]);
    return { hevc: true };
  }
  console.log('本机 ffmpeg 没有 libx265，跳过 HEVC 样片');
  return { hevc: false };
}

// ---------- 临时开发服务器 ----------

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function startDevServer() {
  const port = await freePort();
  const vite = path.join(projectRoot, 'node_modules', 'vite', 'bin', 'vite.js');
  const child = spawn(process.execPath, [vite, '--port', String(port), '--strictPort'], {
    cwd: projectRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (chunk) => {
    log += chunk;
  });
  child.stderr.on('data', (chunk) => {
    log += chunk;
  });

  const url = `http://localhost:${port}/`;
  // 要么服务器可以访问了，要么进程自己退了（比如 Vite 发现这个项目已经有一个开发服务器在跑）
  const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
  try {
    await Promise.race([
      waitFor(
        async () => {
          try {
            return (await fetch(url)).ok;
          } catch {
            return false;
          }
        },
        { timeout: 30000, interval: 200, label: '开发服务器启动' },
      ),
      exited.then(() => {
        throw new Error('vite exited');
      }),
    ]);
  } catch {
    const other = /Found another Vite dev process for this project at (\S+)/.exec(log);
    if (other) {
      console.log(`这个项目已经有开发服务器在跑，直接用它：${other[1]}`);
      return { url: other[1], stop: () => {} };
    }
    child.kill();
    throw new Error(`开发服务器没有启动成功：\n${log}`);
  }
  return { url, stop: () => child.kill() };
}

// ---------- 驾驭页面 ----------

let downloadDir = '';
let shotDir = '';

async function openApp(page, url) {
  for (let attempt = 1; ; attempt++) {
    try {
      await page.goto(url, { waitUntil: 'load' });
      await waitFor(() => page.$eval('#preset-list', (node) => node.children.length === 4), { label: '预设渲染', timeout: 15000 });
      return;
    } catch (error) {
      // 开发服务器偶尔会在页面刚打开时让它自己刷新一次；遇到就重开
      if (attempt >= 3) throw error;
      console.log(`  页面刚打开就被刷新了（第 ${attempt} 次），重开：${String(error.message).split('\n')[0]}`);
      await sleep(1000);
    }
  }
}

async function snapshot(page) {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll('.file'), (card) => {
      const text = (selector) => {
        const node = card.querySelector(selector);
        return node && !node.hidden ? node.textContent.replace(/\s+/g, ' ').trim() : '';
      };
      // “原片 / 输出”信息行由一段段文字组成，用“ · ”连起来，例如“原片 · 1920x1080 · 30fps · …”
      const segments = (selector) =>
        card.querySelector(selector).hidden
          ? ''
          : Array.from(card.querySelectorAll(`${selector} > span`), (node) => node.textContent).join(' · ');
      return {
        name: card.querySelector('.file-name').textContent,
        status: card.dataset.status,
        size: text('.file-size'),
        meta: segments('.file-meta'),
        detail: segments('.file-detail'),
        // “输出”行里被高亮（和原片不一样）的那几段
        changed: Array.from(card.querySelectorAll('.file-detail .is-changed'), (node) => node.textContent),
        notes: text('.file-notes'),
        progress: card.querySelector('.progress-label').textContent,
        statusText: text('.file-status'),
        actions: Array.from(card.querySelectorAll('.file-actions > *'), (node) => node.textContent),
      };
    }),
  );
}

const byName = (state, name) => state.find((item) => item.name === name);

const summaryText = (page) => page.$eval('#queue-summary', (node) => (node.hidden ? '' : node.textContent));
const themeNow = (page) => page.evaluate(() => document.documentElement.dataset.theme);

// 每个卡片的缩略图：显示了没有、解码出来没有、原始宽高（用来确认横竖和旋转方向）
const posterState = (page) =>
  page.evaluate(() =>
    Array.from(document.querySelectorAll('.file'), (card) => {
      const image = card.querySelector('.file-poster-image');
      return {
        name: card.querySelector('.file-name').textContent,
        shown: !image.hidden,
        loaded: image.classList.contains('is-loaded'),
        width: image.naturalWidth,
        height: image.naturalHeight,
        duration: card.querySelector('.file-duration').textContent,
        ext: card.querySelector('.file-ext').textContent,
      };
    }),
  );

// 缩略图在后台一个一个截，不等“就绪”，所以要单独等
function waitPosters(page, count) {
  return waitFor(
    async () => {
      const state = await posterState(page);
      return state.filter((item) => item.shown && item.loaded).length >= count ? state : false;
    },
    { label: `截 ${count} 个缩略图` },
  );
}

async function clickPreset(page, label) {
  return page.evaluate((label) => {
    // 点击后预设会被重绘，所以要回 DOM 里读新画出来的那一颗
    const find = () =>
      Array.from(document.querySelectorAll('.preset')).find((node) => node.querySelector('.preset-label').textContent === label);
    find().click();
    return find().getAttribute('aria-pressed');
  }, label);
}

async function clickItemAction(page, name, label) {
  return page.evaluate(
    (name, label) => {
      const card = Array.from(document.querySelectorAll('.file')).find((node) => node.querySelector('.file-name').textContent === name);
      if (!card) return `找不到卡片 ${name}`;
      const control = Array.from(card.querySelectorAll('.file-actions > *')).find((node) => node.textContent === label);
      if (!control) return `卡片 ${name} 上没有「${label}」`;
      control.click();
      return 'ok';
    },
    name,
    label,
  );
}

async function waitProbed(page, count) {
  await waitFor(
    async () => {
      const state = await snapshot(page);
      return state.length === count && state.every((item) => item.status !== 'probing');
    },
    { label: `读取 ${count} 个文件` },
  );
  return snapshot(page);
}

// 等到所有文件都不在 排队/压缩 中；期间每次轮询都回调一次，方便抓进行中的截图
async function waitSettled(page, timeout, onTick) {
  const start = Date.now();
  for (;;) {
    const state = await snapshot(page);
    if (onTick) await onTick(state);
    if (state.every((item) => ['done', 'error', 'canceled'].includes(item.status))) return { state, seconds: (Date.now() - start) / 1000 };
    if (Date.now() - start > timeout) throw new Error('等待超时：全部压缩完成');
    await sleep(40);
  }
}

// 从“14.7 MB → 预计 2.9 MB”这样的文字里取“→”后面的体积（MB）
const parseAfterMb = (text) => {
  const hit = /→ (?:预计 )?([\d.]+) (KB|MB|GB)/.exec(text);
  if (!hit) return null;
  return Number(hit[1]) * { KB: 1 / 1024, MB: 1, GB: 1024 }[hit[2]];
};

const probeJson = (file) =>
  JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file], { encoding: 'utf8' }));
const streamOf = (file, type) => probeJson(file).streams.find((stream) => stream.codec_type === type);

// 用 ffmpeg 解出第一帧（会按旋转信息自动摆正），再从 PNG 文件头里读出宽高
function displayedFrameSize(file, pngPath) {
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', file, '-frames:v', '1', pngPath]);
  const png = readFileSync(pngPath);
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

const downloadedName = (name) => name.replace(/\.mp4$/, '_compressed.mp4');

// 下载目录里每个文件的“大小:修改时间”
function downloadDirState() {
  const state = new Map();
  for (const entry of readdirSync(downloadDir)) {
    try {
      const stats = statSync(path.join(downloadDir, entry));
      state.set(entry, `${stats.size}:${stats.mtimeMs}`);
    } catch {
      // 正在改名的临时文件，忽略
    }
  }
  return state;
}

// 点某个卡片的“下载”，等文件真正落到下载目录
async function downloadItem(page, name) {
  const before = downloadDirState();
  const clicked = await clickItemAction(page, name, '下载');
  // 同名文件可能被直接覆盖（无头模式下 Chrome 就是这样），所以“出现新文件”或“某个文件变了”都算下载完成
  const file = await waitFor(
    () => {
      const now = downloadDirState();
      return [...now.keys()].find((entry) => !entry.endsWith('.crdownload') && now.get(entry) !== before.get(entry));
    },
    { timeout: 20000, interval: 100, label: `下载 ${name}` },
  );
  await sleep(300);
  return { clicked, path: path.join(downloadDir, file), file };
}

// 没在压缩的卡片不应该露出进度条
const progressBarsHidden = (page) =>
  page.evaluate(() =>
    Array.from(document.querySelectorAll('.file'))
      .filter((card) => card.dataset.status !== 'running')
      .every((card) => getComputedStyle(card.querySelector('.progress')).display === 'none'),
  );

// ---------- 两个阶段 ----------

async function phaseMain(page, url, mediaDir, hasHevc) {
  console.log('\n=== 阶段 A：主流程 ===');
  await openApp(page, url);

  const banner = await page.$eval('#browser-banner', (node) => (node.hidden ? '' : `${node.dataset.level}: ${node.textContent}`));
  check('浏览器能力检查通过（没有横幅）', banner === '', banner);

  const wideName = 'sample_1080p.mp4';
  const portraitName = 'sample_portrait_60fps.mp4';
  const smallName = 'sample_small.mp4';
  const brokenName = 'notvideo.mp4';
  const hevcName = 'sample_hevc.mp4';
  const uploads = [wideName, portraitName, smallName, ...(hasHevc ? [hevcName] : []), brokenName].map((name) => path.join(mediaDir, name));
  const validNames = uploads.map((file) => path.basename(file)).filter((name) => name !== brokenName);

  await (await page.$('#file-input')).uploadFile(...uploads);
  const probeStart = Date.now();
  let state = await waitProbed(page, uploads.length);
  console.log(`读取 ${uploads.length} 个文件用时 ${Date.now() - probeStart} ms`);
  for (const item of state) console.log('  ', JSON.stringify(item));

  const wide = byName(state, wideName);
  const portrait = byName(state, portraitName);
  const small = byName(state, smallName);
  const broken = byName(state, brokenName);
  const hevc = byName(state, hevcName);

  check(`${uploads.length} 个文件都出现在列表里`, state.length === uploads.length);
  check('1080p 样片：就绪并给出预估体积', wide.status === 'ready' && wide.size.includes('预计'), wide.size);
  check(
    '1080p 样片：显示原片的分辨率、帧率、编码、码率、音轨（时长挪到了缩略图角上）',
    wide.meta.startsWith('原片 · 1920x1080 · 30fps · H.264 · 12.2 Mbps') && /音频 AAC 单声道 48 kHz \d+ kbps$/.test(wide.meta),
    wide.meta,
  );
  check('1080p 样片：显示这档会怎么压', wide.detail === '输出 · 1280x720 · 30fps · 视频 2.4 Mbps · 音频 96 kbps', wide.detail);
  check('1080p 样片：只有分辨率被标成“会变”', wide.changed.join(',') === '1280x720', wide.changed.join(','));
  check(
    '竖屏样片：短边 720，不需要缩放，没有任何一项被标成“会变”',
    portrait.detail.startsWith('输出 · 720x1280 · 60fps') && portrait.changed.length === 0,
    `${portrait.meta} | ${portrait.detail} | 会变：${portrait.changed.join(',')}`,
  );
  check('原片已经很小：给出“建议不压”，音频原样复制', small.notes.includes('建议不压') && small.detail.endsWith('音频原样复制'), `${small.size} | ${small.notes} | ${small.detail}`);
  if (hasHevc) check('HEVC 样片：能读取，编码显示为 H.265', hevc.status === 'ready' && hevc.meta.startsWith('原片 · 1280x720 · 30fps · H.265'), `${hevc.status} | ${hevc.meta} | ${hevc.size}`);
  check('不是视频的文件：报错但不影响别的', broken.status === 'error' && broken.statusText.includes('认不出'), broken.statusText);
  check('失败卡片有“重试”“移除”', broken.actions.join(',') === '重试,移除', broken.actions.join(','));
  check('就绪卡片只有“移除”', wide.actions.join(',') === '移除', wide.actions.join(','));
  check('“开始压缩”按钮可用', await page.$eval('#start-button', (node) => !node.disabled));
  check('没在压缩的卡片不显示进度条', await progressBarsHidden(page));
  const arrowDisplay = await page.evaluate(
    () => getComputedStyle(document.querySelector('.file[data-status="error"] .file-size-arrow')).display,
  );
  check('没有预估体积时不显示箭头', arrowDisplay === 'none', `display: ${arrowDisplay}`);

  // ---------- 缩略图、角标、预计省多少、合计条 ----------

  const posters = await waitPosters(page, validNames.length);
  for (const poster of posters) console.log('   缩略图', JSON.stringify(poster));
  const widePoster = byName(posters, wideName);
  const portraitPoster = byName(posters, portraitName);
  check(
    '读得出来的文件都截出了缩略图',
    validNames.every((name) => {
      const poster = byName(posters, name);
      return poster.shown && poster.loaded && poster.width > 0;
    }),
    posters.map((poster) => `${poster.name}:${poster.shown ? `${poster.width}x${poster.height}` : '无'}`).join(' / '),
  );
  check('横屏视频的缩略图是横的，竖屏视频是竖的', widePoster.width > widePoster.height && portraitPoster.height > portraitPoster.width, `${widePoster.width}x${widePoster.height} / ${portraitPoster.width}x${portraitPoster.height}`);
  check('缩略图角上写着时长和格式', widePoster.duration === '0:10' && widePoster.ext === 'MP4', `${widePoster.ext} ${widePoster.duration}`);
  check('读不出来的文件没有缩略图', !byName(posters, brokenName).shown);

  const savingPill = await page.evaluate((name) => {
    const card = Array.from(document.querySelectorAll('.file')).find((node) => node.querySelector('.file-name').textContent === name);
    const pill = card.querySelector('.file-saving');
    return pill.hidden ? '' : pill.textContent;
  }, wideName);
  check('就绪的文件写着“预计小了多少”', /^预计小了 \d+%$/.test(savingPill), savingPill);
  check('标题旁的数字是文件数', (await page.$eval('#queue-count', (node) => node.textContent)) === String(uploads.length));

  const estimateSummary = await summaryText(page);
  check('还没开始压时，合计条先按预估给出总数', estimateSummary.startsWith(`${validNames.length} 个文件，合计`) && estimateSummary.includes('预计'), estimateSummary);

  const estimates = {};
  const summaries = {};
  for (const label of ['高清 1080p', '均衡 720p', '极小 480p']) {
    const pressed = await clickPreset(page, label);
    estimates[label] = byName(await snapshot(page), wideName).size;
    summaries[label] = await summaryText(page);
    check(`预设「${label}」能选中`, pressed === 'true', estimates[label]);
  }
  const values = Object.values(estimates).map(parseAfterMb).filter((value) => value !== null);
  check('档位越狠、预估体积越小', values.length === 3 && values[0] > values[1] && values[1] > values[2], values.join(' > '));
  const summaryValues = [summaries['高清 1080p'], summaries['极小 480p']].map(parseAfterMb);
  check('切换压缩方式后合计条跟着重算', summaryValues.every(Boolean) && summaryValues[0] > summaryValues[1], `${summaryValues[0]} MB > ${summaryValues[1]} MB`);
  await clickPreset(page, '均衡 720p');
  await page.screenshot({ path: path.join(shotDir, '01-ready.png'), fullPage: true });

  await (await page.$('#file-input')).uploadFile(path.join(mediaDir, wideName));
  const noticeText = await page.$eval('#notice', (node) => (node.hidden ? '' : node.textContent));
  state = await snapshot(page);
  check('重复添加的文件被跳过并提示', state.length === uploads.length && noticeText.includes('跳过了 1 个'), noticeText);

  const readyState = await snapshot(page);
  const cdp = await page.createCDPSession();
  const downloads = [];
  cdp.on('Browser.downloadWillBegin', (event) => downloads.push({ guid: event.guid, name: event.suggestedFilename, state: 'inProgress', bytes: 0 }));
  cdp.on('Browser.downloadProgress', (event) => {
    const download = downloads.find((item) => item.guid === event.guid);
    if (download) {
      download.state = event.state;
      download.bytes = event.receivedBytes;
    }
  });
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDir, eventsEnabled: true });

  let midShotTaken = false;
  await page.click('#start-button');
  const run = await waitSettled(page, 180000, async (tick) => {
    if (!midShotTaken && tick.some((item) => item.status === 'running' && Number.parseInt(item.progress, 10) >= 10)) {
      midShotTaken = true;
      await page.screenshot({ path: path.join(shotDir, '02-running.png'), fullPage: true });
    }
  });
  state = run.state;
  console.log(`${validNames.length} 个有效文件共压了 ${run.seconds.toFixed(2)} 秒`);
  for (const item of state) console.log('  ', JSON.stringify(item));

  const finalWide = byName(state, wideName);
  check('所有有效文件全部压缩完成', validNames.every((name) => byName(state, name).status === 'done'));
  check('坏文件保持失败，不拖累别的文件', byName(state, brokenName).status === 'error');
  check('完成卡片写明用了哪一档、小了多少', /已压缩 · 均衡 720p · 小了 \d+%/.test(finalWide.statusText), finalWide.statusText);
  check('完成卡片有“下载”“移除”', finalWide.actions.join(',') === '下载,移除', finalWide.actions.join(','));
  const summaryTextNow = await summaryText(page);
  check('出现合计汇总', summaryTextNow.startsWith(`已压缩 ${validNames.length} 个文件`), summaryTextNow);
  check('有 2 个以上结果时出现“全部下载”', await page.$eval('#download-all-button', (node) => !node.hidden));
  check('没在压缩的卡片不显示进度条', await progressBarsHidden(page));

  // 预估是按目标码率算的；实际和预估差得多，说明编码器没有按目标码率压（60fps 样片曾经因此超标一倍）
  for (const name of validNames) {
    const estimateMb = parseAfterMb(byName(readyState, name).size);
    const actualMb = parseAfterMb(byName(state, name).size);
    const deviation = Math.abs(actualMb - estimateMb) / estimateMb;
    check(`${name}：实际体积和预估相差不到 25%`, deviation <= 0.25, `预估 ${estimateMb.toFixed(2)} MB，实际 ${actualMb.toFixed(2)} MB，偏差 ${Math.round(deviation * 100)}%`);
  }
  await page.screenshot({ path: path.join(shotDir, '03-done.png'), fullPage: true });

  for (const name of validNames) {
    const { clicked, file } = await downloadItem(page, name);
    const download = downloads.at(-1);
    check(`下载 ${name}`, clicked === 'ok' && download?.state === 'completed' && file === downloadedName(name), `${file} | ${download?.bytes} bytes`);
  }

  // 用 ffprobe 核对下载下来的文件本身
  const expectations = [
    { name: wideName, width: 1280, height: 720 },
    { name: portraitName, width: 720, height: 1280 },
    { name: smallName, width: 640, height: 360 },
    ...(hasHevc ? [{ name: hevcName, width: 1280, height: 720 }] : []),
  ];
  for (const expected of expectations) {
    const file = path.join(downloadDir, downloadedName(expected.name));
    const video = streamOf(file, 'video');
    const audio = streamOf(file, 'audio');
    const sourceVideo = streamOf(path.join(mediaDir, expected.name), 'video');
    check(
      `${expected.name}：输出是 H.264 视频 + AAC 音频`,
      video?.codec_name === 'h264' && audio?.codec_name === 'aac',
      `${video?.codec_name} ${video?.width}x${video?.height} ${video?.nb_frames}帧 ${Math.round(video.bit_rate / 1000)}kbps / ${audio?.codec_name} ${audio?.sample_rate}Hz ${audio?.channels}ch ${Math.round(audio.bit_rate / 1000)}kbps`,
    );
    check(
      `${expected.name}：输出画面是 ${expected.width}x${expected.height}`,
      video?.width === expected.width && video?.height === expected.height,
      `实际 ${video?.width}x${video?.height}`,
    );
    check(
      `${expected.name}：帧数和帧率与原片一致`,
      Number(video?.nb_frames) === Number(sourceVideo?.nb_frames) && video?.avg_frame_rate === sourceVideo?.avg_frame_rate,
      `输出 ${video?.nb_frames} 帧 ${video?.avg_frame_rate}fps，原片 ${sourceVideo?.nb_frames} 帧 ${sourceVideo?.avg_frame_rate}fps`,
    );
  }

  const downloadsBefore = downloads.length;
  await page.click('#download-all-button');
  await sleep(4000);
  const batch = downloads.slice(downloadsBefore);
  check('「全部下载」把每个结果都下了一遍', batch.length === validNames.length && batch.every((item) => item.state === 'completed'), batch.map((item) => item.state).join(', ') || '（无）');

  // 拖放：用页面里构造的 File 模拟 drop 事件
  const droppedName = 'dropped_small.mp4';
  await page.evaluate((base64, droppedName) => {
    const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File([bytes], droppedName, { type: 'video/mp4' }));
    window.__testDataTransfer = dataTransfer;
    document.body.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer }));
  }, readFileSync(path.join(mediaDir, smallName)).toString('base64'), droppedName);
  const highlighted = await page.$eval('#drop-zone', (node) => node.classList.contains('is-dragover'));
  await page.evaluate(() =>
    document.body.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: window.__testDataTransfer })),
  );
  const highlightCleared = await page.$eval('#drop-zone', (node) => !node.classList.contains('is-dragover'));
  state = await waitProbed(page, uploads.length + 1);
  const dropped = byName(state, droppedName);
  check('拖到页面上能添加文件', dropped?.status === 'ready', `${dropped?.status} ${dropped?.size}`);
  check('拖放时拖放区高亮、松手后恢复', highlighted && highlightCleared);
  await clickItemAction(page, droppedName, '移除');
  check('“移除”能删掉卡片', (await snapshot(page)).length === uploads.length);

  // ---------- 主题：默认深色，点一下换浅色并记住，不跟随系统配色 ----------

  await page.evaluate(() => window.scrollTo(0, 0));
  check('默认是深色主题', (await themeNow(page)) === 'dark');
  await page.screenshot({ path: path.join(shotDir, '04-dark.png'), fullPage: true });
  await page.click('#theme-toggle');
  await sleep(450); // 等颜色过渡走完再截图
  check('点一下换成浅色主题', (await themeNow(page)) === 'light');
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: path.join(shotDir, '05-light.png'), fullPage: true });
  await page.setViewport({ width: 430, height: 900, deviceScaleFactor: 2 });
  await page.screenshot({ path: path.join(shotDir, '06-narrow-light.png'), fullPage: true });
  // 系统配色是深色也不该把界面改回去：主题只认用户点过的那一下
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
  check('主题不跟随系统配色', (await themeNow(page)) === 'light');
  await page.emulateMediaFeatures([]);
  await page.setViewport({ width: 1100, height: 950, deviceScaleFactor: 1 });
  // 故意停在浅色：下一个阶段重新打开页面，验证主题被记住了

  await page.click('#clear-button');
  await waitFor(async () => (await snapshot(page)).length === 0, { label: '清空' });
  const afterClear = await page.evaluate(() => ({
    emptyVisible: !document.getElementById('empty-state').hidden,
    startDisabled: document.getElementById('start-button').disabled,
    clearDisabled: document.getElementById('clear-button').disabled,
    summaryHidden: document.getElementById('queue-summary').hidden,
  }));
  check('“清空”后回到空状态', Object.values(afterClear).every(Boolean), JSON.stringify(afterClear));
}

async function phaseCancel(page, url, mediaDir) {
  console.log('\n=== 阶段 B：取消与重试 ===');
  await openApp(page, url);

  // 上一个阶段故意停在浅色：重新打开页面之后应该还是浅色
  check('重新打开后记住上次选的主题', (await themeNow(page)) === 'light');
  await page.click('#theme-toggle');
  await sleep(400);
  check('再点一下换回深色', (await themeNow(page)) === 'dark');

  const longName = 'sample_long_60s.mp4';
  const portraitName = 'sample_portrait_60fps.mp4';
  const rotatedName = 'sample_rotated.mp4';
  await (await page.$('#file-input')).uploadFile(...[longName, portraitName, rotatedName].map((name) => path.join(mediaDir, name)));
  const state = await waitProbed(page, 3);
  const rotated = byName(state, rotatedName);
  check(
    '带旋转信息的竖屏视频：按显示方向识别',
    rotated.meta.startsWith('原片 · 1080x1920 · 30fps') && rotated.detail.startsWith('输出 · 720x1280 · 30fps'),
    `${rotated.meta} | ${rotated.detail}`,
  );
  const rotatedPoster = byName(await waitPosters(page, 3), rotatedName);
  check('带旋转信息的视频：缩略图也是摆正的', rotatedPoster.height > rotatedPoster.width, `${rotatedPoster.width}x${rotatedPoster.height}`);

  await page.click('#start-button');
  await waitFor(async () => byName(await snapshot(page), longName)?.status === 'running', { timeout: 20000, interval: 20, label: '长样片开始压缩' });
  let snapshotNow = await snapshot(page);
  const queuedPortrait = byName(snapshotNow, portraitName);
  check('一次只压一个：后一个在排队', queuedPortrait.status === 'queued' && queuedPortrait.statusText === '排队中', `${queuedPortrait.status} ${queuedPortrait.statusText}`);
  check('压缩中的卡片只有“取消”', byName(snapshotNow, longName).actions.join(',') === '取消', byName(snapshotNow, longName).actions.join(','));
  check('压缩中“开始压缩”不可点、“清空”不可点', await page.evaluate(() => document.getElementById('start-button').disabled && document.getElementById('clear-button').disabled));

  // 排队中的两个都取消掉；否则取消正在压的那个之后，队列会接着去压它们
  const cancelQueuedRotated = await clickItemAction(page, rotatedName, '取消');
  const cancelQueued = await clickItemAction(page, portraitName, '取消');
  snapshotNow = await snapshot(page);
  const canceledQueued = [byName(snapshotNow, portraitName), byName(snapshotNow, rotatedName)];
  check(
    '排队中的文件能取消',
    cancelQueued === 'ok' && cancelQueuedRotated === 'ok' && canceledQueued.every((item) => item.status === 'canceled' && item.statusText === '已取消'),
    canceledQueued.map((item) => item.actions.join(',')).join(' / '),
  );

  await waitFor(async () => Number.parseInt(byName(await snapshot(page), longName)?.progress, 10) >= 5, { timeout: 60000, interval: 15, label: '长样片进度到 5%' });
  const beforeCancel = byName(await snapshot(page), longName);
  const cancelAt = Date.now();
  await clickItemAction(page, longName, '取消');
  await waitFor(async () => ['canceled', 'done', 'error'].includes(byName(await snapshot(page), longName)?.status), { timeout: 20000, interval: 20, label: '取消生效' });
  const canceledLong = byName(await snapshot(page), longName);
  check(
    '压缩中的文件能取消',
    canceledLong.status === 'canceled' && canceledLong.statusText === '已取消',
    `进度 ${beforeCancel.progress} 时取消，${Date.now() - cancelAt} ms 后停下`,
  );
  check('取消后没有残留的“下载”', !canceledLong.actions.includes('下载'), canceledLong.actions.join(','));
  await page.screenshot({ path: path.join(shotDir, '07-canceled.png'), fullPage: true });

  for (const name of [longName, portraitName, rotatedName]) await clickItemAction(page, name, '重试');
  snapshotNow = await snapshot(page);
  check('“重试”让文件回到就绪', snapshotNow.every((item) => item.status === 'ready'), snapshotNow.map((item) => item.status).join(','));
  await page.click('#start-button');
  const retry = await waitSettled(page, 240000);
  const longDone = byName(retry.state, longName);
  check('重试后三个文件都压完', retry.state.every((item) => item.status === 'done'), retry.state.map((item) => `${item.name}:${item.status}`).join(', '));
  console.log(`  60 秒 1080p + 8 秒竖屏 60fps + 10 秒带旋转 1080p，共压了 ${retry.seconds.toFixed(2)} 秒`);
  console.log('  长样片结果：', JSON.stringify({ size: longDone.size, statusText: longDone.statusText }));

  // 带旋转信息的样片：下载后各解一帧，确认输出摆正后的尺寸是 720x1280
  const rotatedOutput = await downloadItem(page, rotatedName);
  const sourceFrame = displayedFrameSize(path.join(mediaDir, rotatedName), path.join(shotDir, 'frame-rotated-source.png'));
  const outputFrame = displayedFrameSize(rotatedOutput.path, path.join(shotDir, 'frame-rotated-output.png'));
  const rotatedVideo = streamOf(rotatedOutput.path, 'video');
  check(
    '带旋转信息的视频：输出摆正后是 720x1280',
    rotatedOutput.file === downloadedName(rotatedName) && outputFrame.width === 720 && outputFrame.height === 1280,
    `原片解码 ${sourceFrame.width}x${sourceFrame.height}；输出文件里存的是 ${rotatedVideo?.width}x${rotatedVideo?.height}，解码摆正后 ${outputFrame.width}x${outputFrame.height}`,
  );
}

// ---------- 阶段 C：自定义分辨率、帧率、画质 ----------

async function pressCard(page, id) {
  await page.evaluate((id) => document.querySelector(`.preset[data-id="${id}"]`).click(), id);
}

/** 等队列压完并核对完成状态，然后逐个下载，用 ffprobe 核对视频流。 */
async function finishCustomRound(page, expectations, doneLabel) {
  await page.click('#start-button');
  const run = await waitSettled(page, 120000);
  check(doneLabel.label, run.state.every((item) => item.status === 'done') && doneLabel.status.test(byName(run.state, doneLabel.name).statusText), run.state.map((item) => `${item.name}:${item.status} ${item.statusText}`).join(' / '));
  for (const [name, width, height, frameRate, frames, hasAudio] of expectations) {
    const { path: file } = await downloadItem(page, name);
    const video = streamOf(file, 'video');
    const audio = streamOf(file, 'audio');
    check(
      `${name}：产物是 ${width}x${height}、${frameRate}fps、${frames} 帧${hasAudio ? '' : '、没有音轨'}`,
      video.width === width && video.height === height && video.avg_frame_rate === `${frameRate}/1` && Number(video.nb_frames) === frames && (hasAudio ? audio !== undefined : audio === undefined),
      `实际 ${video.width}x${video.height} ${video.avg_frame_rate}fps ${video.nb_frames} 帧${audio ? `，音频 ${audio.codec_name}` : '，无音轨'}`,
    );
  }
}

async function phaseCustom(page, url, mediaDir) {
  console.log('\n=== 阶段 C：自定义分辨率、帧率、画质 ===');
  const wideName = 'sample_1080p.mp4';
  const portraitName = 'sample_portrait_60fps.mp4';
  const noAudioName = 'sample_noaudio.mp4';

  // 第一轮：480p + 30fps + 体积优先
  await openApp(page, url);
  await (await page.$('#file-input')).uploadFile(...[wideName, portraitName, noAudioName].map((name) => path.join(mediaDir, name)));
  await waitProbed(page, 3);

  await pressCard(page, 'custom');
  check(
    '选“自定义”：卡片被选中，三个下拉框出现',
    (await page.$eval('.preset[data-id="custom"]', (node) => node.getAttribute('aria-pressed'))) === 'true' &&
      (await page.$eval('#custom-settings', (node) => !node.hidden)),
  );
  let state = await snapshot(page);
  check('自定义的默认值和“均衡”一样', byName(state, wideName).detail.endsWith('视频 2.4 Mbps · 音频 96 kbps'), byName(state, wideName).detail);
  check(
    '没有音轨的样片：原片和输出两行都写“无音轨”',
    byName(state, noAudioName).meta.endsWith('无音轨') && byName(state, noAudioName).detail.endsWith('无音轨'),
    `${byName(state, noAudioName).meta} | ${byName(state, noAudioName).detail}`,
  );

  await page.select('#custom-resolution', '480');
  await page.select('#custom-frame-rate', '30');
  await page.select('#custom-quality', 'low');
  state = await snapshot(page);
  const wide = byName(state, wideName);
  const portrait = byName(state, portraitName);
  check('横片选 480p：输出 854x480', wide.detail === '输出 · 854x480 · 30fps · 视频 738 kbps · 音频 64 kbps', wide.detail);
  check('竖片 60fps 选 480p + 30fps：输出 480x854、30fps', portrait.detail === '输出 · 480x854 · 30fps · 视频 738 kbps · 音频 64 kbps', portrait.detail);
  check(
    '会变的两项被高亮，没变的不高亮',
    portrait.changed.join(',') === '480x854,30fps' && wide.changed.join(',') === '854x480',
    `竖片：${portrait.changed.join(',')} | 横片：${wide.changed.join(',')}`,
  );
  check('“自定义”卡片上写着当前选项', (await page.$eval('.preset[data-id="custom"] .preset-description', (node) => node.textContent)) === '480p · 30fps · 体积优先');
  await page.screenshot({ path: path.join(shotDir, '08-custom.png'), fullPage: true });

  await finishCustomRound(
    page,
    [
      [wideName, 854, 480, 30, 300, true],
      [portraitName, 480, 854, 30, 240, true],
      [noAudioName, 854, 480, 30, 300, false],
    ],
    { label: '第一轮（480p + 30fps + 体积优先）：三个文件都压完', name: wideName, status: /^已压缩 · 自定义 480p · 30fps · 体积优先 · 小了 \d+%/ },
  );

  // 第二轮：分辨率保持原样、帧率降到 24、画质优先。顺便验证推荐预设和自定义之间来回切换
  await openApp(page, url);
  await (await page.$('#file-input')).uploadFile(...[wideName, portraitName].map((name) => path.join(mediaDir, name)));
  await waitProbed(page, 2);
  await pressCard(page, 'custom');
  await page.select('#custom-resolution', 'keep');
  await page.select('#custom-frame-rate', '24');
  await page.select('#custom-quality', 'high');
  state = await snapshot(page);
  // 画质优先时音频上限是 128 kbps；样片的音轨在 127–153 kbps 之间，离目标很近，所以会被原样复制
  const widePlan = /^输出 · 1920x1080 · 24fps · 视频 6\.1 Mbps · 音频(?:原样复制| 128 kbps)$/;
  const portraitPlan = /^输出 · 720x1280 · 24fps · 视频 2\.7 Mbps · 音频(?:原样复制| 128 kbps)$/;
  check('分辨率保持原样、帧率降到 24：横片', widePlan.test(byName(state, wideName).detail), byName(state, wideName).detail);
  check('分辨率保持原样、帧率降到 24：竖片', portraitPlan.test(byName(state, portraitName).detail), byName(state, portraitName).detail);
  check('只有帧率被标成“会变”', byName(state, wideName).changed.join(',') === '24fps' && byName(state, portraitName).changed.join(',') === '24fps');

  await pressCard(page, 'small');
  state = await snapshot(page);
  check(
    '切回推荐预设：下拉框收起，估算跟着变',
    (await page.$eval('#custom-settings', (node) => node.hidden)) && byName(state, wideName).detail.startsWith('输出 · 854x480 · 30fps · 视频 1.1 Mbps'),
    byName(state, wideName).detail,
  );
  await pressCard(page, 'custom');
  state = await snapshot(page);
  check('再切回自定义：之前选的选项还在', widePlan.test(byName(state, wideName).detail), byName(state, wideName).detail);

  await finishCustomRound(
    page,
    [
      [wideName, 1920, 1080, 24, 240, true],
      [portraitName, 720, 1280, 24, 192, true],
    ],
    { label: '第二轮（原分辨率 + 24fps + 画质优先）：两个文件都压完', name: wideName, status: /^已压缩 · 自定义 原分辨率 · 24fps · 画质优先 · 小了 \d+%/ },
  );
}

// ---------- 入口 ----------

async function main() {
  for (const tool of ['ffmpeg', 'ffprobe']) execFileSync(tool, ['-version'], { stdio: 'ignore' });
  if (!existsSync(chrome)) throw new Error(`找不到 Chrome：${chrome}（可以用 --chrome= 指定路径）`);

  const workDir = mkdtempSync(path.join(tmpdir(), 'mp4-compress-smoke-'));
  const mediaDir = path.join(workDir, 'media');
  downloadDir = path.join(workDir, 'downloads');
  shotDir = path.join(workDir, 'shots');
  for (const dir of [mediaDir, downloadDir, shotDir]) mkdirSync(dir);

  console.log('造样片…');
  const { hevc: hasHevc } = makeFixtures(mediaDir);

  const server = arg('--url', '') ? null : await startDevServer();
  const url = arg('--url', '') || server.url;
  console.log(`测试地址：${url}`);

  const browser = await puppeteer.launch({ executablePath: chrome, headless: true, args: ['--no-first-run', '--disable-extensions'] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1100, height: 950, deviceScaleFactor: 1 });
  page.on('dialog', (dialog) => void dialog.accept());
  const consoleMessages = [];
  page.on('console', (message) => {
    if (message.type() === 'error' || message.type() === 'warning') {
      consoleMessages.push(`[${message.type()}] ${message.text()} ${message.location()?.url ?? ''}`);
    }
  });
  page.on('pageerror', (error) => consoleMessages.push(`[pageerror] ${error.message}`));

  try {
    await phaseMain(page, url, mediaDir, hasHevc);
    await phaseCancel(page, url, mediaDir);
    await phaseCustom(page, url, mediaDir);
  } catch (error) {
    check('脚本顺利跑完', false, String(error.stack ?? error).split('\n').slice(0, 3).join('\n'));
  } finally {
    console.log('\n页面 console 的 error/warning：', consoleMessages.length ? `\n  ${consoleMessages.join('\n  ')}` : '（无）');
    check('页面没有 console error', !consoleMessages.some((message) => message.startsWith('[error]') || message.startsWith('[pageerror]')));
    await browser.close();
    server?.stop();
  }

  const failed = results.filter((item) => !item.ok);
  console.log(`\n合计 ${results.length} 项，失败 ${failed.length} 项`);
  if (keep || failed.length > 0) {
    console.log(`临时目录保留在 ${workDir}`);
  } else {
    rmSync(workDir, { recursive: true, force: true });
  }
  process.exitCode = failed.length ? 1 : 0;
}

void main();
