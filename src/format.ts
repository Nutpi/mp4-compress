/** 界面上用到的格式化函数，都是纯函数。 */

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;

  const units = ['MB', 'GB', 'TB'];
  let value = bytes / (1024 * 1024);
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[unit]}`;
}

/** 把 bit/s 转成带单位的码率，例如 1536000 → "1.5 Mbps"。 */
export function formatBitrate(bitsPerSecond: number): string {
  if (bitsPerSecond >= 1_000_000) return `${(bitsPerSecond / 1_000_000).toFixed(1)} Mbps`;
  return `${Math.round(bitsPerSecond / 1000)} kbps`;
}

/** 秒数转成 m:ss 或 h:mm:ss。 */
export function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const minuteText = hours > 0 ? String(minutes).padStart(2, '0') : String(minutes);
  return `${hours > 0 ? `${hours}:` : ''}${minuteText}:${String(secs).padStart(2, '0')}`;
}

/** 用短边称呼分辨率，例如 1920x1080 → "1080p"。 */
export function resolutionLabel(width: number, height: number): string {
  return `${Math.round(Math.min(width, height))}p`;
}

/** 文件扩展名的大写，压在缩略图的角上；没有扩展名时显示 VIDEO。 */
export function extensionLabel(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  const extension = dot > 0 ? fileName.slice(dot + 1) : '';
  return extension ? extension.toUpperCase().slice(0, 5) : 'VIDEO';
}

/** 输出文件名：去掉原扩展名，加上 _compressed.mp4。 */
export function outputName(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  const base = dot > 0 ? fileName.slice(0, dot) : fileName;
  return `${base}_compressed.mp4`;
}

/** 压缩后比原来小了百分之几；变大了返回负数，算不出来返回 null。 */
export function percentSmaller(beforeBytes: number, afterBytes: number): number | null {
  if (!(beforeBytes > 0)) return null;
  return Math.round((1 - afterBytes / beforeBytes) * 100);
}

// ---------- 原片信息 ----------

const VIDEO_CODEC_LABELS: Record<string, string> = {
  avc: 'H.264',
  hevc: 'H.265',
  vp9: 'VP9',
  av1: 'AV1',
  vp8: 'VP8',
  prores: 'ProRes',
};

const AUDIO_CODEC_LABELS: Record<string, string> = {
  aac: 'AAC',
  opus: 'Opus',
  mp3: 'MP3',
  vorbis: 'Vorbis',
  flac: 'FLAC',
  ac3: 'Dolby Digital',
  eac3: 'Dolby Digital Plus',
  dts: 'DTS',
  truehd: 'Dolby TrueHD',
};

/** 把 Mediabunny 里的编码名翻成大家熟悉的名字，例如 avc → H.264。 */
export function videoCodecLabel(codec: string | null): string {
  if (!codec) return '未知编码';
  return VIDEO_CODEC_LABELS[codec] ?? codec;
}

export function audioCodecLabel(codec: string | null): string {
  if (!codec) return '未知编码';
  if (codec.startsWith('pcm-')) return 'PCM';
  return AUDIO_CODEC_LABELS[codec] ?? codec;
}

/** 30 → "30fps"，29.97002997 → "29.97fps"。 */
export function formatFrameRate(frameRate: number): string {
  const nearest = Math.round(frameRate);
  return `${Math.abs(frameRate - nearest) < 0.005 ? nearest : frameRate.toFixed(2)}fps`;
}

/** 1 → 单声道，2 → 立体声，6 → 5.1 声道。 */
export function formatChannels(channels: number): string {
  if (channels === 1) return '单声道';
  if (channels === 2) return '立体声';
  if (channels === 6) return '5.1 声道';
  if (channels === 8) return '7.1 声道';
  return `${channels} 声道`;
}

/** 48000 → "48 kHz"，44100 → "44.1 kHz"。 */
export function formatSampleRate(hertz: number): string {
  return `${Math.round(hertz / 100) / 10} kHz`;
}
