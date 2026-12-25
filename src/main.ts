import {
  checkBrowserSupport,
  compressVideo,
  probeVideo,
  readThumbnail,
  toUserMessage,
  type BrowserSupport,
  type ProbeResult,
} from './engine.ts';
import {
  DEFAULT_CUSTOM,
  DEFAULT_PRESET_ID,
  FRAME_RATE_OPTIONS,
  PRESETS,
  QUALITIES,
  RESOLUTION_OPTIONS,
  customSettings,
  describeCustomOptions,
  estimateOutputBytes,
  getPreset,
  getQuality,
  isLowGain,
  planCompression,
  type CompressionPlan,
  type CompressionSettings,
  type CustomOptions,
  type Option,
} from './presets.ts';
import {
  audioCodecLabel,
  extensionLabel,
  formatBitrate,
  formatBytes,
  formatChannels,
  formatDuration,
  formatFrameRate,
  formatSampleRate,
  outputName,
  percentSmaller,
  videoCodecLabel,
} from './format.ts';

type ItemStatus = 'probing' | 'ready' | 'queued' | 'running' | 'done' | 'canceled' | 'error';

type CompressResult = {
  blob: Blob;
  url: string;
  name: string;
  /** 压缩时用的设置，例如“均衡 720p” */
  settingsLabel: string;
};

type Item = {
  id: number;
  file: File;
  status: ItemStatus;
  probe: ProbeResult | null;
  /** 排队时选定的压缩设置；压缩时用的就是它 */
  settings: CompressionSettings | null;
  plan: CompressionPlan | null;
  /** 按设置估算的输出体积（字节） */
  estimate: number | null;
  lowGain: boolean;
  progress: number;
  outputBytes: number;
  result: CompressResult | null;
  error: string | null;
  abort: AbortController | null;
  /** 缩略图（JPEG 的 data URL）；还没截、或者截不出来时为 null */
  thumbnail: string | null;
  view: ItemView;
};

type ItemView = {
  root: HTMLLIElement;
  poster: HTMLElement;
  posterImage: HTMLImageElement;
  ext: HTMLElement;
  duration: HTMLElement;
  name: HTMLElement;
  sizeBefore: HTMLElement;
  sizeArrow: HTMLElement;
  sizeAfter: HTMLElement;
  saving: HTMLElement;
  meta: HTMLElement;
  detail: HTMLElement;
  notes: HTMLElement;
  progress: HTMLElement;
  progressTrack: HTMLElement;
  progressBar: HTMLElement;
  progressLabel: HTMLElement;
  status: HTMLElement;
  statusChip: HTMLElement;
  statusDetail: HTMLElement;
  actions: HTMLElement;
  /** 上一次画上去的状态，用来在“刚压完”的那一下触发闪光 */
  drawnStatus: ItemStatus | null;
};

/** “原片 / 输出”信息行里的一段文字；changed 的段会高亮，一眼看出哪些要变。 */
type InfoSegment = {
  text: string;
  changed?: boolean;
};

function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`页面上缺少 #${id}`);
  return element as T;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/** 引用 index.html 里的一枚线性图标（#i-名字）。图标不带文字，不会影响按钮上读出来的文字。 */
function icon(name: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

function span(className: string): HTMLSpanElement {
  const node = document.createElement('span');
  node.className = className;
  return node;
}

const dropZone = byId('drop-zone');
const fileInput = byId<HTMLInputElement>('file-input');
const browserBanner = byId('browser-banner');
const notice = byId('notice');
const presetList = byId('preset-list');
const customSettingsBox = byId('custom-settings');
const customResolution = byId<HTMLSelectElement>('custom-resolution');
const customFrameRate = byId<HTMLSelectElement>('custom-frame-rate');
const customQuality = byId<HTMLSelectElement>('custom-quality');
const startButton = byId<HTMLButtonElement>('start-button');
const startLabel = byId('start-label');
const clearButton = byId<HTMLButtonElement>('clear-button');
const downloadAllButton = byId<HTMLButtonElement>('download-all-button');
const emptyState = byId('empty-state');
const queueSummary = byId('queue-summary');
const queueCount = byId('queue-count');
const fileList = byId('file-list');
const themeToggle = byId<HTMLButtonElement>('theme-toggle');

/** “自定义”这张卡片在预设列表里的编号 */
const CUSTOM_ID = 'custom';

/** 每张压缩方式卡片左上角的图标 */
const PRESET_ICONS: Record<string, string> = { high: 'monitor', balanced: 'phone', small: 'shrink', custom: 'sliders' };

/** 缩略图长边的像素数：卡片上显示 132 宽，留够两倍屏用的余量 */
const THUMBNAIL_LONG_SIDE = 288;

/** 主题记在浏览器本地；键名和 index.html 里那段提前执行的脚本要一致 */
const THEME_KEY = 'mp4-compress:theme';

let presetId: string = DEFAULT_PRESET_ID;
let custom: CustomOptions = DEFAULT_CUSTOM;
/** 当前对所有“还没开始压”的文件生效的设置 */
let currentSettings: CompressionSettings = getPreset(presetId);
let supported = false;
let running = false;
const items: Item[] = [];
let nextId = 1;

// ---------- 添加、移除文件 ----------

function isSameFile(a: File, b: File): boolean {
  return a.name === b.name && a.size === b.size && a.lastModified === b.lastModified;
}

async function addFiles(files: FileList | readonly File[]): Promise<void> {
  // 必须先同步拷下来：<input> 重置 value 之后、拖放事件结束之后，这份列表就空了
  const list = Array.from(files);
  // 页面刚打开时浏览器能力检查可能还没做完；不等的话，这时候拖进来的文件会被悄悄丢掉
  await bootDone;
  if (!supported) return;

  let skipped = 0;
  for (const file of list) {
    if (items.some((item) => isSameFile(item.file, file))) {
      skipped += 1;
      continue;
    }
    const item = createItem(file);
    items.push(item);
    fileList.append(item.view.root);
    void fillProbe(item);
  }
  if (skipped > 0) showNotice(`跳过了 ${skipped} 个已经添加过的文件`);
  renderQueue();
}

function createItem(file: File): Item {
  const item: Item = {
    id: nextId++,
    file,
    status: 'probing',
    probe: null,
    settings: null,
    plan: null,
    estimate: null,
    lowGain: false,
    progress: 0,
    outputBytes: 0,
    result: null,
    error: null,
    abort: null,
    thumbnail: null,
    view: null as unknown as ItemView,
  };
  item.view = createItemView(item);
  renderItem(item);
  return item;
}

async function fillProbe(item: Item): Promise<void> {
  item.status = 'probing';
  item.error = null;
  renderItem(item);
  renderQueue();

  try {
    item.probe = await probeVideo(item.file);
    applySettings(item);
    item.status = running ? 'queued' : 'ready';
    // 缩略图在后台慢慢截，不让它拖住“就绪”
    queueThumbnail(item);
  } catch (error) {
    item.status = 'error';
    item.error = toUserMessage(error);
  }
  renderItem(item);
  renderQueue();
}

/** 把当前设置套到这个文件上，算出具体参数和预估体积。 */
function applySettings(item: Item): void {
  if (!item.probe) return;
  item.settings = currentSettings;
  // 没有音轨时传 0 而不是 null：null 表示“读不出码率”，会让预估体积多算一段音频
  item.plan = planCompression(currentSettings, item.probe.video, item.probe.audio ? item.probe.audio.bitrate : 0);
  item.estimate = estimateOutputBytes(item.plan, item.probe.duration);
  item.lowGain = isLowGain(item.estimate, item.file.size);
}

function removeItem(item: Item): void {
  discardResult(item);
  const index = items.indexOf(item);
  if (index >= 0) items.splice(index, 1);
  item.view.root.remove();
  renderQueue();
}

function discardResult(item: Item): void {
  if (item.result) URL.revokeObjectURL(item.result.url);
  item.result = null;
}

function cancelItem(item: Item): void {
  // 还没轮到的不用动引擎，直接标记成已取消
  if (item.status === 'queued') {
    item.status = 'canceled';
    renderItem(item);
    renderQueue();
    return;
  }
  item.abort?.abort();
}

function retryItem(item: Item): void {
  if (item.probe) {
    applySettings(item);
    item.status = running ? 'queued' : 'ready';
    renderItem(item);
    renderQueue();
  } else {
    void fillProbe(item);
  }
}

// ---------- 缩略图 ----------

// 一次只截一个：几个文件同时解码会抢同一个硬件解码器，也会拖慢正在跑的压缩
let thumbnailTurn: Promise<unknown> = Promise.resolve();

/** 排队给这个文件截缩略图，截好了更新卡片；期间文件被移除的话结果直接丢掉。 */
function queueThumbnail(item: Item): void {
  const probe = item.probe;
  if (!probe) return;
  // 取一成进度处的画面：避开片头的黑场和 logo，又不用解太多帧
  const atSeconds = Math.min(probe.duration * 0.1, 30);

  thumbnailTurn = thumbnailTurn.then(async () => {
    // 这里永远不让它抛出去：一旦这条链变成失败状态，后面所有文件的缩略图都会被跳过
    try {
      const thumbnail = await readThumbnail(item.file, atSeconds, THUMBNAIL_LONG_SIDE);
      if (thumbnail === null || !items.includes(item)) return;
      item.thumbnail = thumbnail;
      renderItem(item);
    } catch {
      // 截不出来就保持占位图
    }
  });
}

// ---------- 队列：一次只压一个，避免几个任务抢同一个硬件编码器 ----------

function startQueue(): void {
  for (const item of items) {
    if (item.status !== 'ready') continue;
    item.status = 'queued';
    renderItem(item);
  }
  void runQueue();
}

async function runQueue(): Promise<void> {
  if (running) return;
  running = true;
  renderQueue();
  try {
    for (;;) {
      const item = items.find((candidate) => candidate.status === 'queued');
      if (!item) break;
      await processItem(item);
    }
  } finally {
    running = false;
    renderQueue();
  }
}

async function processItem(item: Item): Promise<void> {
  const settings = item.settings;
  if (!settings) {
    item.status = 'error';
    item.error = '还没准备好压缩参数';
    renderItem(item);
    return;
  }

  item.status = 'running';
  item.progress = 0;
  item.outputBytes = 0;
  item.error = null;
  item.abort = new AbortController();
  renderItem(item);
  renderQueue();

  try {
    const blob = await compressVideo(item.file, settings, {
      signal: item.abort.signal,
      onProgress: (progress, outputBytes) => {
        item.progress = progress;
        item.outputBytes = outputBytes;
        requestRender(item);
      },
    });
    item.result = { blob, url: URL.createObjectURL(blob), name: outputName(item.file.name), settingsLabel: settings.label };
    item.status = 'done';
  } catch (error) {
    item.status = item.abort.signal.aborted ? 'canceled' : 'error';
    item.error = toUserMessage(error);
  } finally {
    item.abort = null;
    renderItem(item);
    renderQueue();
  }
}

// ---------- 压缩设置 ----------

const optionTarget = <T>(options: readonly Option<T>[], value: string): T =>
  options.find((option) => option.value === value)?.target ?? options[0].target;
const optionValue = <T>(options: readonly Option<T>[], target: T): string =>
  options.find((option) => option.target === target)?.value ?? options[0].value;

function fillSelect<T>(select: HTMLSelectElement, options: readonly Option<T>[]): void {
  select.replaceChildren(
    ...options.map((option) => {
      const node = document.createElement('option');
      node.value = option.value;
      node.textContent = option.label;
      return node;
    }),
  );
}

function settingsCard(id: string, label: string, description: string): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'preset';
  button.dataset.id = id;
  button.setAttribute('aria-pressed', String(id === presetId));

  const iconNode = span('preset-icon');
  iconNode.append(icon(PRESET_ICONS[id] ?? 'sliders'));

  const check = span('preset-check');
  check.setAttribute('aria-hidden', 'true');
  check.append(icon('check'));

  const head = span('preset-head');
  const labelNode = span('preset-label');
  labelNode.textContent = label;
  head.append(labelNode);
  if (id === DEFAULT_PRESET_ID) head.append(Object.assign(span('preset-tag'), { textContent: '默认' }));

  const descriptionNode = span('preset-description');
  descriptionNode.textContent = description;
  const text = span('preset-text');
  text.append(head, descriptionNode);

  button.append(iconNode, check, text);
  button.addEventListener('click', () => usePreset(id));
  return button;
}

function renderSettings(): void {
  presetList.replaceChildren(
    ...PRESETS.map((preset) => settingsCard(preset.id, preset.label, preset.description)),
    settingsCard(CUSTOM_ID, '自定义', describeCustomOptions(custom)),
  );
  customSettingsBox.hidden = presetId !== CUSTOM_ID;
  customResolution.value = optionValue(RESOLUTION_OPTIONS, custom.shortSide);
  customFrameRate.value = optionValue(FRAME_RATE_OPTIONS, custom.frameRate);
  customQuality.value = getQuality(custom.qualityId).id;
}

/** 改了设置之后，还没开始压的文件按新设置重新估算；正在压的和已压完的不受影响。 */
function replanPending(): void {
  for (const item of items) {
    if (item.status !== 'ready' && item.status !== 'queued') continue;
    applySettings(item);
    renderItem(item);
  }
  // 每个文件的预估变了，队首的合计也要跟着重算
  renderSummary(items.filter((item) => item.status === 'done'));
}

function usePreset(id: string): void {
  if (id === presetId) return;
  presetId = id;
  currentSettings = id === CUSTOM_ID ? customSettings(custom) : getPreset(id);
  renderSettings();
  replanPending();
}

function setCustom(patch: Partial<CustomOptions>): void {
  custom = { ...custom, ...patch };
  presetId = CUSTOM_ID;
  currentSettings = customSettings(custom);
  renderSettings();
  replanPending();
}

customResolution.addEventListener('change', () => setCustom({ shortSide: optionTarget(RESOLUTION_OPTIONS, customResolution.value) }));
customFrameRate.addEventListener('change', () => setCustom({ frameRate: optionTarget(FRAME_RATE_OPTIONS, customFrameRate.value) }));
customQuality.addEventListener('change', () => setCustom({ qualityId: customQuality.value }));

// ---------- 渲染 ----------

function setText(element: HTMLElement, text: string): void {
  element.textContent = text;
  element.hidden = text === '';
}

function renderInfoLine(element: HTMLElement, label: string, segments: InfoSegment[]): void {
  const labelNode = document.createElement('span');
  labelNode.className = 'file-info-label';
  labelNode.textContent = label;
  element.replaceChildren(labelNode);
  for (const segment of segments) {
    const node = document.createElement('span');
    if (segment.changed) node.className = 'is-changed';
    node.textContent = segment.text;
    element.append(node);
  }
  element.hidden = false;
}

/** 压完之后压了多少：“小了 80%”“反而大了 4%”“体积没变”。 */
function savingPhrase(percent: number): string {
  if (percent > 0) return `小了 ${percent}%`;
  if (percent < 0) return `反而大了 ${-percent}%`;
  return '体积没变';
}

/** 原片信息：分辨率、帧率、编码、码率、音轨。时长压在缩略图的角上，这里不再重复。 */
function sourceSegments(probe: ProbeResult): InfoSegment[] {
  const segments: InfoSegment[] = [{ text: `${probe.video.width}x${probe.video.height}` }];
  if (probe.video.frameRate > 0) segments.push({ text: formatFrameRate(probe.video.frameRate) });
  segments.push({ text: `${videoCodecLabel(probe.videoCodec)}${probe.isHdr ? ' · HDR' : ''}` });
  if (probe.video.bitrate !== null) segments.push({ text: formatBitrate(probe.video.bitrate) });

  if (probe.audio) {
    const audio = [audioCodecLabel(probe.audio.codec), formatChannels(probe.audio.channels), formatSampleRate(probe.audio.sampleRate)];
    if (probe.audio.bitrate !== null) audio.push(formatBitrate(probe.audio.bitrate));
    segments.push({ text: `音频 ${audio.join(' ')}` });
  } else {
    segments.push({ text: '无音轨' });
  }
  return segments;
}

/** 输出信息：和原片比变了的地方高亮。 */
function planSegments(probe: ProbeResult, plan: CompressionPlan): InfoSegment[] {
  const segments: InfoSegment[] = [];
  segments.push({
    text: `${plan.width}x${plan.height}`,
    changed: plan.width !== probe.video.width || plan.height !== probe.video.height,
  });
  if (plan.frameRate !== null) {
    // 相差不到半帧不算变化，比如 29.97 变成 30
    segments.push({
      text: formatFrameRate(plan.frameRate),
      changed: probe.video.frameRate > 0 && Math.abs(plan.frameRate - probe.video.frameRate) > 0.5,
    });
  }
  segments.push({ text: `视频 ${formatBitrate(plan.videoBitrate)}` });
  segments.push({
    text: probe.audio === null ? '无音轨' : plan.reencodeAudio ? `音频 ${formatBitrate(plan.audioBitrate ?? 0)}` : '音频原样复制',
  });
  return segments;
}

function collectNotes(item: Item): string {
  if (!item.probe) return '';
  const notes: string[] = [];
  if (item.lowGain) notes.push('原片体积已经很小，再压画质会下降、体积却省不了多少，建议不压');
  if (item.probe.isHdr) notes.push('原片是 HDR：压完仍是 HDR，在支持 HDR 的设备上正常显示，不支持的设备上会偏淡');
  return notes.join('\n');
}

function renderQueue(): void {
  fileList.hidden = items.length === 0;
  emptyState.hidden = items.length > 0;
  // 有了文件，拖放区就收成一条，把高度让给列表
  document.body.classList.toggle('has-files', items.length > 0);
  queueCount.textContent = String(items.length);
  queueCount.hidden = items.length === 0;

  const doneItems = items.filter((item) => item.status === 'done');
  downloadAllButton.hidden = doneItems.length < 2;

  const readyCount = items.filter((item) => item.status === 'ready').length;
  startButton.disabled = !supported || running || readyCount === 0;
  startButton.dataset.running = String(running);
  startLabel.textContent = running ? '压缩中…' : '开始压缩';
  clearButton.disabled = !items.some((item) => item.status !== 'queued' && item.status !== 'running');

  renderSummary(doneItems);
}

/** 队列顶上的合计体积：有压完的就按实际结果算；一个都没压完时，先按预估算给人一个数。 */
function renderSummary(doneItems: Item[]): void {
  const isDone = doneItems.length > 0;
  const reported = isDone
    ? doneItems
    : items.filter((item) => item.estimate !== null && (item.status === 'ready' || item.status === 'queued' || item.status === 'running'));
  if (reported.length === 0) {
    queueSummary.hidden = true;
    queueSummary.dataset.signature = '';
    return;
  }

  const before = reported.reduce((sum, item) => sum + item.file.size, 0);
  const after = reported.reduce((sum, item) => sum + (isDone ? item.result?.blob.size ?? 0 : item.estimate ?? 0), 0);
  const saving = percentSmaller(before, after);

  // 内容没变就不动它：这个区域会频繁重算，而它是 aria-live 的，重画一次读屏软件就播报一次
  const signature = `${isDone}|${reported.length}|${before}|${after}|${saving}`;
  if (queueSummary.dataset.signature === signature) {
    queueSummary.hidden = false;
    return;
  }
  queueSummary.dataset.signature = signature;

  const beforeNode = document.createElement('strong');
  beforeNode.textContent = formatBytes(before);
  const afterNode = document.createElement('strong');
  afterNode.className = 'is-after';
  afterNode.textContent = (isDone ? '' : '预计 ') + formatBytes(after);

  // 一根比例条：整条是原体积，亮的一段是（预计）压完的体积
  const barFill = span('summary-bar-fill');
  barFill.style.width = `${before > 0 ? Math.min(100, Math.max(0, (after / before) * 100)) : 0}%`;
  const bar = span('summary-bar');
  bar.setAttribute('aria-hidden', 'true');
  bar.append(barFill);

  queueSummary.classList.toggle('is-done', isDone);
  queueSummary.replaceChildren(
    document.createTextNode(`${isDone ? '已压缩 ' : ''}${reported.length} 个文件，合计 `),
    beforeNode,
    document.createTextNode(' → '),
    afterNode,
    bar,
  );
  if (saving !== null) {
    // 还在预估的阶段要带上“预计”两个字，免得被当成已经压出来的结果
    const pill = span('saving-pill');
    pill.textContent = saving > 0 ? `${isDone ? '' : '预计'}省 ${saving}%` : savingPhrase(saving);
    pill.dataset.tone = saving > 0 ? (isDone ? 'ok' : '') : 'warn';
    // 前面留一个空格：纯空白的文本节点在弹性容器里不占位，但拷贝出来的文字不会和前面的数字粘在一起
    queueSummary.append(' ', pill);
  }
  queueSummary.hidden = false;
}

function createItemView(item: Item): ItemView {
  const root = document.createElement('li');
  root.className = 'file';
  root.dataset.id = String(item.id);
  root.innerHTML = `
    <div class="file-poster">
      <span class="file-poster-fallback">
        <svg class="icon icon-fallback-film"><use href="#i-film" /></svg>
        <svg class="icon icon-fallback-error"><use href="#i-alert" /></svg>
      </span>
      <img class="file-poster-image" alt="" decoding="async" hidden />
      <span class="file-badge file-ext"></span>
      <span class="file-badge file-duration"></span>
    </div>
    <div class="file-main">
      <div class="file-head">
        <p class="file-name"></p>
        <p class="file-status">
          <span class="status-chip" aria-live="polite"></span>
          <span class="status-detail"></span>
        </p>
        <div class="file-actions"></div>
      </div>
      <div class="file-metrics">
        <p class="file-size">
          <span class="file-size-before"></span>
          <span class="file-size-arrow">→</span>
          <strong class="file-size-after"></strong>
        </p>
        <span class="saving-pill file-saving"></span>
      </div>
      <div class="progress">
        <div class="progress-track" role="progressbar" aria-label="压缩进度" aria-valuemin="0" aria-valuemax="100">
          <div class="progress-bar"></div>
        </div>
        <span class="progress-label"></span>
      </div>
      <p class="file-meta file-info"></p>
      <p class="file-detail file-info"></p>
      <p class="file-notes"></p>
    </div>`;

  const find = <T extends HTMLElement>(selector: string): T => {
    const element = root.querySelector<T>(selector);
    if (!element) throw new Error(`文件卡片里找不到 ${selector}`);
    return element;
  };

  const view: ItemView = {
    root,
    poster: find('.file-poster'),
    posterImage: find('.file-poster-image'),
    ext: find('.file-ext'),
    duration: find('.file-duration'),
    name: find('.file-name'),
    sizeBefore: find('.file-size-before'),
    sizeArrow: find('.file-size-arrow'),
    sizeAfter: find('.file-size-after'),
    saving: find('.file-saving'),
    meta: find('.file-meta'),
    detail: find('.file-detail'),
    notes: find('.file-notes'),
    progress: find('.progress'),
    progressTrack: find('.progress-track'),
    progressBar: find('.progress-bar'),
    progressLabel: find('.progress-label'),
    status: find('.file-status'),
    statusChip: find('.status-chip'),
    statusDetail: find('.status-detail'),
    actions: find('.file-actions'),
    drawnStatus: null,
  };
  for (const element of [view.duration, view.saving, view.meta, view.detail, view.notes, view.progress]) element.hidden = true;
  // 缩略图解码出来之后淡入
  view.posterImage.addEventListener('load', () => view.posterImage.classList.add('is-loaded'));
  return view;
}

function makeButton(label: string, className: string, onClick: () => void, iconName?: string): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  if (iconName) button.append(icon(iconName));
  button.append(document.createTextNode(label));
  button.addEventListener('click', onClick);
  return button;
}

function buildActions(item: Item): HTMLElement[] {
  const remove = () => makeButton('移除', 'button button-sm button-quiet', () => removeItem(item), 'x');
  const cancel = () => makeButton('取消', 'button button-sm', () => cancelItem(item));
  const retry = () => makeButton('重试', 'button button-sm', () => retryItem(item), 'retry');

  switch (item.status) {
    case 'ready':
      return [remove()];
    case 'queued':
    case 'running':
      return [cancel()];
    case 'canceled':
    case 'error':
      return [retry(), remove()];
    case 'done': {
      if (!item.result) return [];
      const link = document.createElement('a');
      link.className = 'button button-sm button-primary';
      link.href = item.result.url;
      link.download = item.result.name;
      link.append(icon('download'), document.createTextNode('下载'));
      return [link, remove()];
    }
    default:
      return [];
  }
}

/** 重新放一遍某个 CSS 动画。 */
function replayAnimation(element: HTMLElement, className: string): void {
  element.classList.remove(className);
  // 强制算一次布局，不然连续两次加同一个类浏览器不会重播
  void element.offsetWidth;
  element.classList.add(className);
}

/** 缩略图的角上：文件格式和时长。 */
function renderPoster(item: Item): void {
  const { view, probe } = item;
  const portrait = probe !== null && probe.video.height > probe.video.width;

  view.ext.textContent = extensionLabel(item.file.name);
  view.duration.hidden = probe === null;
  if (probe) view.duration.textContent = formatDuration(probe.duration);
  view.poster.classList.toggle('is-portrait', portrait);

  const thumbnail = item.thumbnail;
  if (thumbnail === null) return;
  if (view.posterImage.getAttribute('src') !== thumbnail) {
    // 竖屏画面在 16:9 的小窗里只占中间一条，背后用同一帧模糊后铺满
    if (portrait) view.poster.style.setProperty('--poster', `url("${thumbnail}")`);
    view.posterImage.src = thumbnail;
  }
  view.posterImage.hidden = false;
}

/** 状态胶囊加上一句补充。两段连起来要读得通，例如“已压缩 · 均衡 720p · 小了 80%”。 */
function renderStatus(item: Item, savingText: string, redrawChip: boolean): void {
  const { view, status } = item;
  let tone = '';
  let glyph: 'spin' | 'dot' | 'ring' | 'check' | 'alert' = 'ring';
  let chip = '就绪';
  let detail = '';

  switch (status) {
    case 'probing':
      tone = 'busy';
      glyph = 'spin';
      chip = '正在读取';
      break;
    case 'queued':
      tone = 'busy';
      glyph = 'dot';
      chip = '排队中';
      break;
    case 'running':
      tone = 'busy';
      glyph = 'spin';
      chip = '压缩中';
      detail = `已生成 ${formatBytes(item.outputBytes)}`;
      break;
    case 'done':
      tone = 'ok';
      glyph = 'check';
      chip = '已压缩';
      detail = [item.result?.settingsLabel, savingText].filter(Boolean).join(' · ');
      break;
    case 'canceled':
      tone = 'muted';
      chip = '已取消';
      break;
    case 'error':
      tone = 'error';
      glyph = 'alert';
      chip = '出错';
      detail = item.error ?? '未知原因';
      break;
    case 'ready':
      break;
  }

  if (redrawChip) {
    view.statusChip.dataset.tone = tone;
    view.statusChip.replaceChildren();
    view.statusChip.append(glyph === 'check' || glyph === 'alert' ? icon(glyph) : span(`status-glyph status-glyph-${glyph}`));
    view.statusChip.append(document.createTextNode(chip));
  }
  view.statusDetail.textContent = detail;
  view.status.replaceChildren(view.statusChip);
  if (detail) view.status.append(document.createTextNode(' · '), view.statusDetail);
}

/** 压缩过程中每个进度回调都要更新的两样东西：进度条和“已生成多少”。 */
function renderProgress(item: Item): void {
  const { view } = item;
  const percent = Math.round(Math.min(1, Math.max(0, item.progress)) * 100);
  view.progressBar.style.width = `${percent}%`;
  view.progressTrack.setAttribute('aria-valuenow', String(percent));
  view.progressLabel.textContent = `${percent}%`;
  view.statusDetail.textContent = `已生成 ${formatBytes(item.outputBytes)}`;
}

function renderItem(item: Item): void {
  const { view, status } = item;
  const previousStatus = view.drawnStatus;
  view.root.dataset.status = status;
  view.drawnStatus = status;
  // 刚压完的那一下闪一圈绿光
  if (status === 'done' && previousStatus !== 'done') replayAnimation(view.root, 'is-flash');

  view.name.textContent = item.file.name;
  view.name.title = item.file.name;
  renderPoster(item);

  const result = status === 'done' ? item.result : null;
  const estimate = status === 'ready' || status === 'queued' || status === 'running' ? item.estimate : null;
  const afterBytes = result ? result.blob.size : estimate;

  view.sizeBefore.textContent = formatBytes(item.file.size);
  view.sizeArrow.hidden = afterBytes === null;
  view.sizeAfter.hidden = afterBytes === null;
  if (afterBytes !== null) {
    // 预估的体积前面带一个“预计”：字小一点、颜色淡一点，和真正压出来的结果区分开
    view.sizeAfter.replaceChildren();
    if (!result) view.sizeAfter.append(Object.assign(span('is-estimate'), { textContent: '预计 ' }));
    view.sizeAfter.append(document.createTextNode(formatBytes(afterBytes)));
  }

  const saving = afterBytes === null ? null : percentSmaller(item.file.size, afterBytes);
  const savingText = saving === null ? '' : savingPhrase(saving);

  // 还没压的时候先告诉用户大概能省多少；压完了这句话并到状态里说，不重复
  if (result === null && afterBytes !== null && saving !== null) {
    view.saving.textContent = `预计${savingText}`;
    view.saving.dataset.tone = saving > 0 ? '' : 'warn';
    view.saving.hidden = false;
  } else {
    view.saving.hidden = true;
  }

  // 读出原片之后一直显示原片信息；输出信息在排好参数之后一直显示，压完了也留着对照
  const showInfo = item.probe !== null && status !== 'probing';
  if (item.probe && showInfo) {
    renderInfoLine(view.meta, '原片', sourceSegments(item.probe));
  } else {
    view.meta.hidden = true;
  }
  if (item.probe && item.plan && showInfo) {
    renderInfoLine(view.detail, '输出', planSegments(item.probe, item.plan));
  } else {
    view.detail.hidden = true;
  }
  setText(view.notes, estimate !== null ? collectNotes(item) : '');

  view.progress.hidden = status !== 'running';
  if (status === 'running') renderProgress(item);

  renderStatus(item, savingText, status !== previousStatus);

  // 按钮只在状态变了的时候重画，免得把指针下面的悬停状态冲掉
  if (status !== previousStatus) view.actions.replaceChildren(...buildActions(item));
}

// 进度回调非常频繁，合到每一帧只重画一次，而且只动进度条和那行状态文字
const pendingRenders = new Set<Item>();
let frameRequested = false;

function requestRender(item: Item): void {
  pendingRenders.add(item);
  if (frameRequested) return;
  frameRequested = true;
  requestAnimationFrame(() => {
    frameRequested = false;
    for (const pending of pendingRenders) {
      // 回调排进队列之后状态可能已经变了（刚好压完、被取消），那就以上一次完整重画为准
      if (pending.status === 'running') renderProgress(pending);
    }
    pendingRenders.clear();
  });
}

let noticeTimer = 0;

function showNotice(text: string): void {
  window.clearTimeout(noticeTimer);
  notice.textContent = text;
  notice.hidden = false;
  noticeTimer = window.setTimeout(() => {
    notice.hidden = true;
  }, 4000);
}

// ---------- 下载 ----------

function triggerDownload(result: CompressResult): void {
  const link = document.createElement('a');
  link.href = result.url;
  link.download = result.name;
  link.click();
}

async function downloadAll(): Promise<void> {
  // 浏览器会拦截“连续自动下载多个文件”，中间留点间隔，必要时它只询问一次
  for (const item of items.filter((candidate) => candidate.status === 'done' && candidate.result)) {
    if (item.result) triggerDownload(item.result);
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
}

// ---------- 事件绑定 ----------

dropZone.addEventListener('click', () => fileInput.click());
dropZone.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  event.preventDefault();
  fileInput.click();
});
fileInput.addEventListener('change', () => {
  void addFiles(fileInput.files ?? []);
  fileInput.value = '';
});

startButton.addEventListener('click', startQueue);
downloadAllButton.addEventListener('click', () => void downloadAll());
clearButton.addEventListener('click', () => {
  for (const item of items.filter((candidate) => candidate.status !== 'queued' && candidate.status !== 'running')) {
    removeItem(item);
  }
});

// 拖到页面任何位置都算数。不拦下来的话，浏览器会直接打开被拖进来的视频文件
function dragHasFiles(event: DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes('Files');
}

let dragDepth = 0;
window.addEventListener('dragenter', (event) => {
  if (!dragHasFiles(event)) return;
  dragDepth += 1;
  dropZone.classList.add('is-dragover');
});
window.addEventListener('dragover', (event) => {
  if (dragHasFiles(event)) event.preventDefault();
});
window.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) dropZone.classList.remove('is-dragover');
});
window.addEventListener('drop', (event) => {
  event.preventDefault();
  dragDepth = 0;
  dropZone.classList.remove('is-dragover');
  const files = event.dataTransfer?.files;
  if (files?.length) void addFiles(files);
});

// 结果只存在内存里，关掉页面就没了；有没下载的结果或没跑完的任务时提醒一下
window.addEventListener('beforeunload', (event) => {
  const unfinished = items.some((item) => item.status === 'queued' || item.status === 'running' || item.status === 'done');
  if (!unfinished) return;
  event.preventDefault();
  event.returnValue = '';
});

// ---------- 深浅色 ----------

function currentTheme(): 'dark' | 'light' {
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
}

/** 换主题，并让按钮的提示跟着变。persist 为 false 时只对这次打开生效，不往本地存。 */
function applyTheme(theme: 'dark' | 'light', persist: boolean): void {
  document.documentElement.dataset.theme = theme;
  themeToggle.setAttribute('aria-label', theme === 'dark' ? '切换到浅色模式' : '切换到深色模式');
  if (!persist) return;
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    // 隐私模式下存不住：这次打开期间照样生效，下次打开回到默认的深色
  }
}

themeToggle.addEventListener('click', () => {
  // 切的那一下让颜色渐变过去，走完就把这条规则摘掉，免得拖慢之后的各种状态切换
  document.documentElement.classList.add('is-theme-switching');
  applyTheme(currentTheme() === 'dark' ? 'light' : 'dark', true);
  window.setTimeout(() => document.documentElement.classList.remove('is-theme-switching'), 340);
});

// ---------- 启动 ----------

async function boot(): Promise<void> {
  // 页面打开前 index.html 里的那段脚本可能已经换了主题，这里只把按钮提示对齐，不改主题
  applyTheme(currentTheme(), false);
  fillSelect(customResolution, RESOLUTION_OPTIONS);
  fillSelect(customFrameRate, FRAME_RATE_OPTIONS);
  fillSelect(
    customQuality,
    QUALITIES.map((quality) => ({ value: quality.id, label: quality.label, target: quality.id })),
  );
  renderSettings();

  let support: BrowserSupport;
  try {
    support = await checkBrowserSupport();
  } catch (error) {
    support = { level: 'error', message: `检查浏览器能力时出错：${toUserMessage(error)}` };
  }
  supported = support.level !== 'error';
  browserBanner.dataset.level = support.level;
  browserBanner.textContent = support.message;
  browserBanner.hidden = support.level === 'ok';
  dropZone.classList.toggle('is-disabled', !supported);
  renderQueue();
}

const bootDone = boot();
