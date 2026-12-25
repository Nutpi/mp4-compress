/**
 * 压缩设置。推荐预设只是预先搭配好的几套，自定义是用户自己挑的搭配；
 * 两者最后都是同一份 CompressionSettings，后面的算法不用区分。
 * 码率单位统一是 bit/s。
 */
export type CompressionSettings = {
  /** 用在“已压缩 · …”这类文案里 */
  label: string;
  /** 输出短边的上限（像素）。原片短边更小时保持原分辨率，不做放大；null 表示保持原样。 */
  shortSide: number | null;
  /** 输出帧率。原片帧率更低时跟随原片，不补帧；null 表示保持原样。 */
  frameRate: number | null;
  /** 30fps 下平均每个像素每帧分到的比特数，越大画质越好、体积越大。 */
  bitsPerPixelPerFrame: number;
  /** 音频码率上限。原片音频码率不比它高多少时直接复制，不重新编码。 */
  audioBitrate: number;
};

export type Preset = CompressionSettings & {
  id: string;
  /** 卡片上的一句话说明 */
  description: string;
};

export const PRESETS: readonly Preset[] = [
  {
    id: 'high',
    label: '高清 1080p',
    description: '保留 1080p，适合在大屏上看',
    shortSide: 1080,
    frameRate: null,
    bitsPerPixelPerFrame: 0.075,
    audioBitrate: 128_000,
  },
  {
    id: 'balanced',
    label: '均衡 720p',
    // “默认”两个字由界面做成标签贴在卡片上，这里不重复写
    description: '手机上看，画质和体积兼顾',
    shortSide: 720,
    frameRate: null,
    bitsPerPixelPerFrame: 0.085,
    audioBitrate: 96_000,
  },
  {
    id: 'small',
    label: '极小 480p',
    description: '体积优先，画质够用',
    shortSide: 480,
    frameRate: null,
    bitsPerPixelPerFrame: 0.09,
    audioBitrate: 64_000,
  },
];

export const DEFAULT_PRESET_ID = 'balanced';

export function getPreset(id: string): Preset {
  return PRESETS.find((preset) => preset.id === id) ?? PRESETS.find((preset) => preset.id === DEFAULT_PRESET_ID) ?? PRESETS[0];
}

// ---------- 自定义 ----------

/** 画质档：决定每个像素分多少比特，以及音频码率上限。 */
export type Quality = {
  id: string;
  label: string;
  bitsPerPixelPerFrame: number;
  audioBitrate: number;
};

export const QUALITIES: readonly Quality[] = [
  { id: 'high', label: '画质优先', bitsPerPixelPerFrame: 0.11, audioBitrate: 128_000 },
  { id: 'medium', label: '均衡', bitsPerPixelPerFrame: 0.085, audioBitrate: 96_000 },
  { id: 'low', label: '体积优先', bitsPerPixelPerFrame: 0.06, audioBitrate: 64_000 },
];

export type Option<T> = {
  /** <select> 里的 value */
  value: string;
  label: string;
  /** 选它之后实际生效的数值 */
  target: T;
};

export const RESOLUTION_OPTIONS: readonly Option<number | null>[] = [
  { value: 'keep', label: '保持原样', target: null },
  { value: '2160', label: '2160p（4K）', target: 2160 },
  { value: '1440', label: '1440p（2K）', target: 1440 },
  { value: '1080', label: '1080p', target: 1080 },
  { value: '720', label: '720p', target: 720 },
  { value: '540', label: '540p', target: 540 },
  { value: '480', label: '480p', target: 480 },
  { value: '360', label: '360p', target: 360 },
];

export const FRAME_RATE_OPTIONS: readonly Option<number | null>[] = [
  { value: 'keep', label: '保持原样', target: null },
  { value: '60', label: '60fps', target: 60 },
  { value: '50', label: '50fps', target: 50 },
  { value: '30', label: '30fps', target: 30 },
  { value: '25', label: '25fps', target: 25 },
  { value: '24', label: '24fps', target: 24 },
  { value: '15', label: '15fps', target: 15 },
];

export type CustomOptions = {
  shortSide: number | null;
  frameRate: number | null;
  qualityId: string;
};

export const DEFAULT_CUSTOM: CustomOptions = { shortSide: 720, frameRate: null, qualityId: 'medium' };

export function getQuality(id: string): Quality {
  return QUALITIES.find((quality) => quality.id === id) ?? QUALITIES[1];
}

/** 把自定义的三个选项念成一句话，例如“720p · 原帧率 · 均衡”。 */
export function describeCustomOptions(options: CustomOptions): string {
  const resolution = options.shortSide === null ? '原分辨率' : `${options.shortSide}p`;
  const frameRate = options.frameRate === null ? '原帧率' : `${options.frameRate}fps`;
  return `${resolution} · ${frameRate} · ${getQuality(options.qualityId).label}`;
}

/** 把自定义的三个选项拼成一份压缩设置。 */
export function customSettings(options: CustomOptions): CompressionSettings {
  const quality = getQuality(options.qualityId);
  return {
    label: `自定义 ${describeCustomOptions(options)}`,
    shortSide: options.shortSide,
    frameRate: options.frameRate,
    bitsPerPixelPerFrame: quality.bitsPerPixelPerFrame,
    audioBitrate: quality.audioBitrate,
  };
}

// ---------- 算法 ----------

/** 从原片读出来的视频事实，要结合设置才能算出具体参数。 */
export type VideoFacts = {
  /** 显示宽高，已经考虑了旋转 */
  width: number;
  height: number;
  /** 帧率；读不出来时为 0 */
  frameRate: number;
  /** 视频码率；读不出来时为 null */
  bitrate: number | null;
};

/** 一个文件在某份设置下的具体压缩参数。 */
export type CompressionPlan = {
  /** 交给 Mediabunny 的目标宽高和填充方式。 */
  resize: { width: number; height: number; fit: 'fill' };
  /** 输出画面尺寸，和实际产物一致，用于显示。 */
  width: number;
  height: number;
  /** 实际的输出帧率；原片帧率读不出来时为 null */
  frameRate: number | null;
  videoBitrate: number;
  /** 是否重新编码音频；false 表示原样复制 */
  reencodeAudio: boolean;
  /** 估算体积用的音频码率 */
  audioBitrate: number | null;
};

const MIN_VIDEO_BITRATE = 200_000;
/** 原片音频码率不超过目标这么多倍时，直接复制 */
const AUDIO_COPY_SLACK = 1.2;
/** 预估体积超过原片的这个比例，就提示“压了也省不了多少” */
const LOW_GAIN_RATIO = 0.8;

/** 把帧率限制在 1 到 120 之间；读不出有效帧率时返回 null。 */
export function normalizeFrameRate(frameRate: number): number | null {
  return Number.isFinite(frameRate) && frameRate > 0 ? Math.min(Math.max(frameRate, 1), 120) : null;
}

/** 和 Mediabunny 的取整规则一致：向上取到偶数（多数编码器要求宽高都是偶数）。 */
const ceilToEven = (value: number) => Math.ceil(value / 2) * 2;

export function shouldReencodeAudio(sourceBitrate: number | null, preset: CompressionSettings): boolean {
  // 读不出原码率时按重新编码算，这样预估体积和实际结果对得上
  return sourceBitrate === null || sourceBitrate > preset.audioBitrate * AUDIO_COPY_SLACK;
}

export function planCompression(settings: CompressionSettings, video: VideoFacts, sourceAudioBitrate: number | null): CompressionPlan {
  // 只缩小、不放大。Mediabunny 的 width/height 是显示方向上的宽和高：短边在横片上是高、在竖片上是宽
  const sourceShortSide = Math.min(video.width, video.height);
  const shortSide = settings.shortSide !== null && settings.shortSide < sourceShortSide ? settings.shortSide : null;
  const landscape = video.width >= video.height;
  // 只给一边时，Mediabunny 把另一边“四舍五入后向上取偶数”。这里照同样的规则把两边都算出来，
  // 界面上显示的输出尺寸才和产物一致（比如 1080p 压到 480p 高是 854x480）
  // 原片本身带着奇数边长时（很少见）也顺手取成偶数，否则编码器会直接报错
  const width =
    shortSide === null
      ? ceilToEven(video.width)
      : landscape
        ? ceilToEven(Math.round((shortSide * video.width) / video.height))
        : shortSide;
  const height =
    shortSide === null
      ? ceilToEven(video.height)
      : landscape
        ? shortSide
        : ceilToEven(Math.round((shortSide * video.height) / video.width));

  // 选了具体帧率就用它，但原片帧率明显更低时跟随原片，不补帧。
  // 29.97 这类帧率和 30 只差一点点，按 30 算，免得输出一个奇怪的 29.97
  const sourceFrameRate = normalizeFrameRate(video.frameRate);
  const frameRate =
    sourceFrameRate === null
      ? null
      : settings.frameRate === null
        ? sourceFrameRate
        : sourceFrameRate >= settings.frameRate * 0.99
          ? settings.frameRate
          : sourceFrameRate;

  const outputPixels = width * height;
  // 帧率越高相邻帧越相似，每帧需要的码率越少，所以码率随帧率的平方根增长，而不是线性增长
  let videoBitrate = Math.max(MIN_VIDEO_BITRATE, outputPixels * settings.bitsPerPixelPerFrame * Math.sqrt(30 * (frameRate ?? 30)));
  if (video.bitrate !== null) {
    // 原片码率本来就不高时，不给比原片更多的码率
    videoBitrate = Math.min(videoBitrate, video.bitrate * 0.85);
  }

  const reencodeAudio = shouldReencodeAudio(sourceAudioBitrate, settings);
  return {
    resize: { width, height, fit: 'fill' },
    width,
    height,
    frameRate,
    videoBitrate: Math.round(videoBitrate),
    reencodeAudio,
    audioBitrate: reencodeAudio ? settings.audioBitrate : sourceAudioBitrate,
  };
}

/** 按码率乘时长估算输出体积（字节）。 */
export function estimateOutputBytes(plan: CompressionPlan, duration: number): number {
  const audioBitrate = plan.audioBitrate ?? 0;
  return Math.round(((plan.videoBitrate + audioBitrate) * duration) / 8);
}

export function isLowGain(estimateBytes: number, sourceBytes: number): boolean {
  return sourceBytes > 0 && estimateBytes >= sourceBytes * LOW_GAIN_RATIO;
}
