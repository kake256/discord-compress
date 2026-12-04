// 複数の動画を選んだ順に1本へ結合しつつ，目標サイズに収める（WebCodecs + Mediabunny）．
// Conversionは入力を1つしか取れないので，各動画をデコードして1つの出力へ順に流し込む．
import {
  Input, Output, BlobSource, BufferTarget, Mp4OutputFormat, ALL_FORMATS, Quality,
  VideoSampleSink, AudioSampleSink, VideoSampleSource, AudioSampleSource, AudioSample,
} from 'mediabunny';
import { plan, retryVideoBps, concatPlanInput } from './plan.js';
import { ensureAac } from './compress.js';

// 出力の音声．動画ごとにサンプリング周波数やチャンネル数が違っても，ここに揃える
export const OUT_RATE = 48_000;
export const OUT_CH = 2;

/** 1本ぶんの情報．長さは映像トラックの最初から最後まで（音声はこの範囲に合わせて切るか，無音で埋める）． */
export async function probeSegment(file) {
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  try {
    const video = await input.getPrimaryVideoTrack();
    if (!video) throw new Error(`${file.name}：映像トラックが見つかりません`);
    if (!(await video.canDecode())) throw new Error(`${file.name}：この映像の形式はデコードできません`);
    let audio = await input.getPrimaryAudioTrack();
    if (audio && !(await audio.canDecode())) audio = null; // 読めない音声は，音声なしとして扱う
    const start = await video.getFirstTimestamp();
    const end = await video.computeDuration();
    const stats = await video.computePacketStats(100);
    return {
      name: file.name,
      start,
      duration: end - start,
      width: await video.getDisplayWidth(),
      height: await video.getDisplayHeight(),
      fps: stats.averagePacketRate,
      hasAudio: !!audio,
    };
  } finally {
    input.dispose?.();
  }
}

/**
 * 線形補間でサンプリング周波数を変え，チャンネルを揃える（動画1本ごとに作り直す）．
 * 入力のチャンネル：1なら左右に複製，2以上なら先頭の2つを使う．
 */
export class LinearResampler {
  constructor(srcRate, srcCh, dstRate = OUT_RATE, dstCh = OUT_CH) {
    this.step = srcRate / dstRate;
    this.srcCh = srcCh;
    this.dstCh = dstCh;
    this.pos = 0;        // 次に出すフレームの位置（bufの先頭からの入力フレーム数）
    this.carry = null;   // 前のチャンクの最後の1フレーム（チャンネルごと）
  }

  /** @param {Float32Array[]} planes 入力のチャンネルごとのデータ @returns {Float32Array[]} 出力のチャンネルごとのデータ */
  push(planes) {
    const mixed = [];
    for (let c = 0; c < this.dstCh; c++) mixed.push(planes[Math.min(c, this.srcCh - 1)]);
    const n = mixed[0].length;
    const lead = this.carry ? 1 : 0;
    const len = n + lead;
    const at = (c, i) => (i < lead ? this.carry[c] : mixed[c][i - lead]);

    let count = 0;
    for (let p = this.pos; Math.floor(p) + 1 < len; p += this.step) count++;
    const out = mixed.map(() => new Float32Array(count));
    let p = this.pos;
    for (let k = 0; k < count; k++, p += this.step) {
      const i = Math.floor(p);
      const f = p - i;
      for (let c = 0; c < this.dstCh; c++) out[c][k] = at(c, i) * (1 - f) + at(c, i + 1) * f;
    }
    if (len > 0) {
      this.carry = mixed.map((_, c) => at(c, len - 1));
      this.pos = p - (len - 1);
    }
    return out;
  }
}

function planesOf(sample) {
  const planes = [];
  for (let c = 0; c < sample.numberOfChannels; c++) {
    const buf = new Float32Array(sample.numberOfFrames);
    sample.copyTo(buf, { planeIndex: c, format: 'f32-planar' });
    planes.push(buf);
  }
  return planes;
}

/** 出力の音声を，0秒から隙間なく書き込む．無音の挿入と，区切りでの切り詰めもここで行う． */
class AudioWriter {
  constructor(source) {
    this.source = source;
    this.frames = 0; // 書き込んだフレーム数（出力の時間軸）
  }

  async write(planes, limitFrames) {
    let n = planes[0].length;
    if (limitFrames !== undefined) n = Math.min(n, limitFrames - this.frames);
    if (n <= 0) return;
    const data = new Float32Array(n * OUT_CH);
    for (let c = 0; c < OUT_CH; c++) data.set(planes[c].subarray(0, n), c * n);
    const s = new AudioSample({
      data, format: 'f32-planar', numberOfChannels: OUT_CH, sampleRate: OUT_RATE,
      timestamp: this.frames / OUT_RATE,
    });
    this.frames += n;
    try { await this.source.add(s); } finally { s.close(); }
  }

  /** untilFramesまで無音で埋める（1秒ずつ） */
  async silenceUntil(untilFrames) {
    while (this.frames < untilFrames) {
      const n = Math.min(untilFrames - this.frames, OUT_RATE);
      await this.write(Array.from({ length: OUT_CH }, () => new Float32Array(n)));
    }
  }
}

async function runConcat(files, infos, p, onProgress, signal) {
  const total = infos.reduce((a, x) => a + x.duration, 0);
  const output = new Output({
    format: new Mp4OutputFormat({ fastStart: 'in-memory' }),
    target: new BufferTarget(),
  });
  const vsrc = new VideoSampleSource({
    codec: 'avc',
    quality: new Quality({ bitrate: p.videoBps, bitrateMode: 'constant' }),
    // 1本目の大きさの枠に，向きを直したうえで縮小して収め，余りは黒帯にする．fpsもここで揃える
    transform: { width: p.width, height: p.height, fit: 'contain', frameRate: p.fps, alpha: 'discard' },
    sizeChangeBehavior: 'passThrough', // 大きさの違う動画も，上のtransformで同じ枠に収める
  });
  output.addVideoTrack(vsrc, { frameRate: p.fps });
  let asrc = null;
  if (p.audioBps) {
    asrc = new AudioSampleSource({ codec: 'aac', quality: new Quality({ bitrate: p.audioBps }) });
    output.addAudioTrack(asrc);
  }

  const abortErr = () => new DOMException('中止しました', 'AbortError');
  const abort = () => output.cancel().catch(() => {});
  signal?.addEventListener('abort', abort, { once: true });
  const audio = asrc ? new AudioWriter(asrc) : null;
  const inputs = [];

  try {
    await output.start();
    let offset = 0;
    for (let i = 0; i < files.length; i++) {
      const info = infos[i];
      const input = new Input({ source: new BlobSource(files[i]), formats: ALL_FORMATS });
      inputs.push(input);
      const vtrack = await input.getPrimaryVideoTrack();
      const atrack = info.hasAudio ? await input.getPrimaryAudioTrack() : null;
      const segStart = info.start;
      const segEnd = info.start + info.duration;
      const segEndFrames = Math.round((offset + info.duration) * OUT_RATE);

      const videoJob = (async () => {
        const sink = new VideoSampleSink(vtrack);
        for await (const s of sink.samples(segStart, segEnd)) {
          try {
            if (signal?.aborted) throw abortErr();
            const t = offset + Math.max(0, s.timestamp - segStart);
            s.setTimestamp(t);
            await vsrc.add(s);
            onProgress?.(Math.min(1, t / total));
          } finally {
            s.close();
          }
        }
      })();

      const audioJob = (async () => {
        if (!audio) return;
        if (atrack) {
          const sink = new AudioSampleSink(atrack);
          let rs = null;
          for await (const s of sink.samples(segStart, segEnd)) {
            try {
              if (signal?.aborted) throw abortErr();
              if (!rs) {
                rs = new LinearResampler(s.sampleRate, s.numberOfChannels);
                // 音声が映像より遅れて始まるときは，その分を無音で埋める
                const at = Math.round((offset + Math.max(0, s.timestamp - segStart)) * OUT_RATE);
                await audio.silenceUntil(Math.min(at, segEndFrames));
              }
              await audio.write(rs.push(planesOf(s)), segEndFrames);
            } finally {
              s.close();
            }
          }
        }
        // 音声のない動画や，音声が映像より短い動画は，区切りまで無音で埋める
        await audio.silenceUntil(segEndFrames);
      })();

      await Promise.all([videoJob, audioJob]);
      offset += info.duration;
    }
    if (signal?.aborted) throw abortErr();
    await output.finalize();
  } catch (e) {
    if (output.state !== 'canceled') await output.cancel().catch(() => {});
    throw e;
  } finally {
    signal?.removeEventListener('abort', abort);
    for (const input of inputs) input.dispose?.();
  }
  return new Blob([output.target.buffer], { type: 'video/mp4' });
}

/**
 * 選んだ順に結合して，targetBytesに収める．目標を超えたら1回だけやり直す（単体の圧縮と同じ規則）．
 * @param {File[]} files
 */
export async function concatToTarget(files, targetBytes, { onProgress, onPlan, signal, override } = {}) {
  if (files.length < 2) throw new Error('結合するには動画を2本以上選んでください');
  const infos = [];
  for (const f of files) infos.push(await probeSegment(f));
  const info = concatPlanInput(infos);
  let p = plan({ targetBytes, ...info });
  if (override) p = { ...p, ...override };
  const aac = p.audioBps ? await ensureAac() : undefined;
  onPlan?.(p, info, infos);

  let blob = await runConcat(files, infos, p, (x) => onProgress?.(x, 1), signal);
  let passes = 1;
  if (blob.size > targetBytes) {
    const videoBps = retryVideoBps(p.videoBps, p.audioBps, blob.size, targetBytes);
    p = { ...p, videoBps, retriedFrom: blob.size };
    onPlan?.(p, info, infos);
    blob = await runConcat(files, infos, p, (x) => onProgress?.(x, 2), signal);
    passes = 2;
  }
  return { blob, plan: p, passes, aac, info, segments: infos };
}
