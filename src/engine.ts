import {
  ALL_FORMATS,
  BlobSource,
  BufferTarget,
  Conversion,
  ConversionCanceledError,
  Input,
  Mp4OutputFormat,
  Output,
  Quality,
  UnsupportedInputFormatError,
  VideoSampleSink,
  canEncodeAudio,
  canEncodeVideo,
  type ConversionAudioOptions,
  type DiscardedTrack,
  type InputAudioTrack,
  type InputVideoTrack,
  type VideoSample,
} from 'mediabunny';
import {
  planCompression,
  shouldReencodeAudio,
  type CompressionPlan,
  type CompressionSettings,
  type VideoFacts,
} from './presets.ts';

/**
 * 压缩引擎：只负责“读出原片信息”和“把一个文件压成 MP4”，不碰界面。
 * 换引擎（比如改成调本机 ffmpeg）时只需要替换这个文件。
 */

/** 采样多少个包来估算码率和帧率。只读文件的一小部分，大文件也很快。 */
const PACKET_SAMPLE_COUNT = 1024;

const DISCARD_REASONS: Record<DiscardedTrack['reason'], string> = {
  discarded_by_user: '轨道被主动丢弃',
  max_track_count_reached: '轨道数量超出 MP4 能放的上限',
  max_track_count_of_type_reached: 'MP4 放不下这么多同类轨道',
  unknown_source_codec: '认不出原片用的编码',
  undecodable_source_codec: '浏览器解不了原片用的编码，可以换 Safari 再试',
  no_encodable_target_codec: '当前浏览器编码不了 MP4 需要的格式',
  cannot_copy: '轨道无法直接复制',
  unknown_maximum_packet_count: '无法确定轨道长度',
};

export type AudioFacts = {
  /** 音频编码在 Mediabunny 里的名字，例如 'aac'；认不出时为 null */
  codec: string | null;
  /** 码率（bit/s）；读不出来时为 null */
  bitrate: number | null;
  channels: number;
  sampleRate: number;
};

export type ProbeResult = {
  /** 时长（秒） */
  duration: number;
  video: VideoFacts;
  /** 视频编码在 Mediabunny 里的名字，例如 'avc'；认不出时为 null */
  videoCodec: string | null;
  isHdr: boolean;
  /** 主音轨的信息；没有音轨时为 null */
  audio: AudioFacts | null;
};

export type CompressHooks = {
  /** progress 是 0 到 1 之间的进度，outputBytes 是已经生成的字节数 */
  onProgress?: (progress: number, outputBytes: number) => void;
  /** 中止这个 signal 会取消压缩，compressVideo 以错误结束 */
  signal?: AbortSignal;
};

export type BrowserSupport = {
  level: 'ok' | 'warn' | 'error';
  message: string;
};

/** 把内部错误翻译成给用户看的一句话。 */
export function toUserMessage(error: unknown): string {
  if (error instanceof ConversionCanceledError) return '已取消';
  if (error instanceof UnsupportedInputFormatError) return '认不出这个文件，不是支持的视频格式';
  if (error instanceof Error) {
    if (error.message === 'NO_VIDEO_TRACK') return '这个文件里没有视频画面';
    if (error.message === 'NO_DURATION') return '读不到视频时长，文件可能已损坏';
    if (error.message === 'EMPTY_OUTPUT') return '没有生成任何数据，文件可能已损坏';
    return error.message || error.name;
  }
  return '未知错误';
}

/** 取出正的有限数，其余情况（0、Infinity、NaN）都算“读不出来”。 */
const positiveFinite = (value: number): number | null => (Number.isFinite(value) && value > 0 ? value : null);

async function readVideoFacts(track: InputVideoTrack): Promise<VideoFacts> {
  const width = await track.getDisplayWidth();
  const height = await track.getDisplayHeight();
  const stats = await track.computePacketStats(PACKET_SAMPLE_COUNT);
  // 帧率优先用 Mediabunny 对“这片子本来是几帧”的判断，读不出来再退回平均每秒包数
  const metrics = await track.computeFrameRateMetrics();
  return {
    width,
    height,
    frameRate: positiveFinite(metrics.bestGuessFrameRate) ?? positiveFinite(stats.averagePacketRate) ?? 0,
    bitrate: positiveFinite(stats.averageBitrate),
  };
}

async function readAudioFacts(track: InputAudioTrack): Promise<AudioFacts> {
  const stats = await track.computePacketStats(PACKET_SAMPLE_COUNT);
  return {
    codec: await track.getCodec(),
    bitrate: positiveFinite(stats.averageBitrate),
    channels: await track.getNumberOfChannels(),
    sampleRate: await track.getSampleRate(),
  };
}

/** 读出原片的时长、分辨率、帧率、码率和音轨信息，用于显示和压缩前预估体积。 */
export async function probeVideo(file: File): Promise<ProbeResult> {
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
  try {
    if (!(await input.canRead())) throw new UnsupportedInputFormatError();

    const videoTrack = await input.getPrimaryVideoTrack();
    if (!videoTrack) throw new Error('NO_VIDEO_TRACK');
    const video = await readVideoFacts(videoTrack);
    const videoCodec = await videoTrack.getCodec();
    const isHdr = await videoTrack.hasHighDynamicRange();

    const audioTrack = await input.getPrimaryAudioTrack();
    const audio = audioTrack ? await readAudioFacts(audioTrack) : null;

    // 元数据里的时长读起来最便宜；文件没写时长时再老老实实扫描一遍
    const duration = (await input.getDurationFromMetadata()) ?? (await input.computeDuration());
    if (!(duration > 0)) throw new Error('NO_DURATION');

    return { duration, video, videoCodec, isHdr, audio };
  } finally {
    input.dispose();
  }
}

/** 截缩略图最多等多久。个别坏文件会让解码一直不返回，不能让它卡住后面的文件。 */
const THUMBNAIL_TIMEOUT = 8000;

/**
 * 从视频里截一帧当缩略图，返回 JPEG 的 data URL；长边不超过 longSide 像素。
 * 解不出画面（浏览器不支持这种编码、文件损坏、等太久）时返回 null，不抛错：
 * 缩略图只是锦上添花，不该影响“这个文件能不能压”的判断。
 */
export async function readThumbnail(file: File, atSeconds: number, longSide: number): Promise<string | null> {
  let timer = 0;
  try {
    return await Promise.race([
      grabFrame(file, atSeconds, longSide),
      // 解码卡住时先放开调用方；迟到的结果没人接，会自己被回收
      new Promise<null>((resolve) => {
        timer = window.setTimeout(() => resolve(null), THUMBNAIL_TIMEOUT);
      }),
    ]);
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
  }
}

async function grabFrame(file: File, atSeconds: number, longSide: number): Promise<string | null> {
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
  let sample: VideoSample | null = null;
  try {
    if (!(await input.canRead())) return null;

    const videoTrack = await input.getPrimaryVideoTrack();
    if (!videoTrack || !(await videoTrack.canDecode())) return null;

    const sink = new VideoSampleSink(videoTrack);
    // 指定的时间点在第一帧之前时 getSample 返回 null，那就退回取第一帧
    sample = await sink.getSample(atSeconds);
    if (!sample) {
      for await (const first of sink.samples()) {
        sample = first;
        break;
      }
    }
    if (!sample) return null;

    const scale = Math.min(1, longSide / Math.max(sample.displayWidth, sample.displayHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(2, Math.round((sample.displayWidth * scale) / 2) * 2);
    canvas.height = Math.max(2, Math.round((sample.displayHeight * scale) / 2) * 2);
    const context = canvas.getContext('2d');
    if (!context) return null;
    // drawWithFit 会按文件里的旋转和镜像信息把画面摆正
    sample.drawWithFit(context, { fit: 'contain' });
    return canvas.toDataURL('image/jpeg', 0.82);
  } finally {
    sample?.close();
    input.dispose();
  }
}

/** 启动时检查浏览器能不能干这个活。 */
export async function checkBrowserSupport(): Promise<BrowserSupport> {
  const modernBrowser = '请换新版的 Chrome、Edge 或 Safari 打开';
  if (typeof VideoEncoder === 'undefined' || typeof VideoDecoder === 'undefined') {
    return { level: 'error', message: `当前浏览器不支持在网页里编码视频。${modernBrowser}` };
  }

  const [canEncodeAvc, canEncodeAac] = await Promise.all([
    canEncodeVideo('avc', { width: 1280, height: 720 }),
    canEncodeAudio('aac'),
  ]);
  if (!canEncodeAvc) return { level: 'error', message: `当前浏览器编码不了 H.264 视频。${modernBrowser}` };
  if (!canEncodeAac) return { level: 'warn', message: '当前浏览器编码不了 AAC 音频，带声音的视频可能压缩失败。' };

  return { level: 'ok', message: '' };
}

function describeDiscarded(tracks: readonly DiscardedTrack[]): string {
  return tracks
    .map(({ track, reason }) => {
      const message = DISCARD_REASONS[reason];
      if (track.isVideoTrack()) return `视频轨道被丢弃：${message}`;
      if (track.isAudioTrack()) return `音频轨道被丢弃：${message}`;
      return message;
    })
    .join('；');
}

/**
 * 变码率画质更好，但个别浏览器或编码器只支持恒定码率，所以先问一下再用。
 * 返回的 Promise 被 Mediabunny 记忆，重复调用没有额外开销。
 */
async function pickVideoBitrateMode(plan: CompressionPlan): Promise<'variable' | 'constant'> {
  const size = { width: plan.width, height: plan.height, frameRate: plan.frameRate ?? 30 };
  const supported = (bitrateMode: 'variable' | 'constant') =>
    canEncodeVideo('avc', { ...size, quality: new Quality({ bitrate: plan.videoBitrate, bitrateMode }) });

  return (await supported('variable')) ? 'variable' : 'constant';
}

/** 把一个视频文件按给定设置压成 MP4，结果放在内存里返回。 */
export async function compressVideo(file: File, settings: CompressionSettings, hooks: CompressHooks = {}): Promise<Blob> {
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
  try {
    const videoTrack = await input.getPrimaryVideoTrack();
    if (!videoTrack) throw new Error('NO_VIDEO_TRACK');
    const facts = await readVideoFacts(videoTrack);

    const audioTrack = await input.getPrimaryAudioTrack();
    const audio = audioTrack ? await readAudioFacts(audioTrack) : null;

    const plan = planCompression(settings, facts, audio ? audio.bitrate : 0);
    const bitrateMode = await pickVideoBitrateMode(plan);

    const target = new BufferTarget();
    const output = new Output({ format: new Mp4OutputFormat(), target });
    const audioQuality = new Quality({ bitrate: settings.audioBitrate });

    const conversion = await Conversion.init({
      input,
      output,
      // 丢弃轨道的情况下面自己处理，不用库再往控制台打警告
      showWarnings: false,
      video: {
        codec: 'avc',
        quality: new Quality({ bitrate: plan.videoBitrate, bitrateMode }),
        // 一定要把帧率告诉编码器：不告诉的话，编码器会按 30fps 估算每帧该分多少码率，
        // 60fps 的视频实际码率就会翻倍。同时输出被规整成恒定帧率，各平台播放反而更稳。
        frameRate: plan.frameRate ?? undefined,
        ...plan.resize,
      },
      audio: async (track): Promise<ConversionAudioOptions> => {
        // 每条音轨单独判断：原片是码率不高的 AAC 就原样复制，避免重新编码损失音质
        const facts = await readAudioFacts(track);
        if (facts.codec === 'aac' && !shouldReencodeAudio(facts.bitrate, settings)) return {};
        return { codec: 'aac', quality: audioQuality };
      },
    });

    // 音视频轨道被丢弃意味着输出会缺画面或缺声音，宁可失败也不悄悄交出一个残缺的文件
    if (!conversion.isValid) {
      throw new Error(describeDiscarded(conversion.discardedTracks) || '这个文件转换不成 MP4');
    }
    const lostTracks = conversion.discardedTracks.filter(({ track }) => track.isVideoTrack() || track.isAudioTrack());
    if (lostTracks.length > 0) throw new Error(describeDiscarded(lostTracks));

    let outputBytes = 0;
    const stopListening = target.on('write', ({ end }) => {
      if (end > outputBytes) outputBytes = end;
    });
    conversion.onProgress = (progress) => hooks.onProgress?.(progress, outputBytes);

    const onAbort = () => void conversion.cancel();
    hooks.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      await conversion.execute();
    } finally {
      hooks.signal?.removeEventListener('abort', onAbort);
      stopListening();
    }

    if (!target.buffer) throw new Error('EMPTY_OUTPUT');
    return new Blob([target.buffer], { type: 'video/mp4' });
  } finally {
    input.dispose();
  }
}
