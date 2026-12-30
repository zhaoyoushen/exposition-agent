import { afterEach, describe, expect, it, vi } from "vitest";
import { levelMeter, peakLevel, samplesSince, SILENCE_LEVEL, WINDOW_SAMPLES } from "./mic";

/*
 * 音量表两次读数之间不留空档（QA EA-QA-41 第 5 条）。
 *
 * 原来每次只看最近 512 个采样点（48 kHz 下约 11 毫秒），调用方每 250 毫秒读一次：一声 0.1 秒的短音
 * 落在两次读数之间就完全漏掉。这里用一个假的 AudioContext 模拟“麦克风里的声音”：一条时间线上哪几段
 * 有声音，音量表读的时候给出它窗口里的波形。
 */

const RATE = 48_000;

/** 一条声音时间线：`sounds` 是有声音的时间段（秒）。`now` 是音频时钟。 */
function fakeAudio(sounds: [number, number][]) {
  const clock = { now: 0 };
  class FakeContext {
    sampleRate = RATE;
    state = "running";
    get currentTime() {
      return clock.now;
    }
    createMediaStreamSource() {
      return { connect: () => undefined };
    }
    createAnalyser() {
      return {
        fftSize: 0,
        // 和真的 AnalyserNode 一样：给出到“现在”为止最近 fftSize 个采样点。
        getByteTimeDomainData(data: Uint8Array) {
          const end = Math.round(clock.now * RATE);
          for (let index = 0; index < data.length; index += 1) {
            const at = (end - data.length + index) / RATE;
            const loud = sounds.some(([from, to]) => at >= from && at < to);
            data[index] = loud ? 128 + 40 : 128;
          }
        },
      };
    }
    close = async () => undefined;
    resume = async () => undefined;
  }
  vi.stubGlobal("AudioContext", FakeContext);
  const meter = levelMeter({} as MediaStream);
  if (!meter) throw new Error("meter");
  return { clock, meter };
}

/** 像调用方那样每 250 毫秒读一次，读 10 秒，返回每次的读数。 */
function readForTenSeconds(audio: ReturnType<typeof fakeAudio>, startAt = 0): number[] {
  const levels: number[] = [];
  for (let tick = 1; tick <= 40; tick += 1) {
    audio.clock.now = startAt + tick * 0.25;
    levels.push(audio.meter.read());
  }
  return levels;
}

afterEach(() => vi.unstubAllGlobals());

describe("两次读数之间的声音", () => {
  it("0.1 秒的短音落在两次读数之间（第 5.1 到 5.2 秒）：读得到", () => {
    // 读数在第 5.00、5.25 秒；原来第 5.25 秒那次只看 5.239 到 5.25 秒，声音早就停了。
    const levels = readForTenSeconds(fakeAudio([[5.1, 5.2]]));
    const heard = levels.filter((level) => level >= SILENCE_LEVEL);
    expect(heard).toHaveLength(1);
    expect(levels[20]).toBeGreaterThanOrEqual(SILENCE_LEVEL); // 第 21 次读数：第 5.25 秒
  });

  it.each([0.05, 1.3, 2.61, 5.0, 5.1, 7.77, 9.85])(
    "0.1 秒的短音从第 %f 秒开始：无论落在哪一刻都读得到",
    (from) => {
      const levels = readForTenSeconds(fakeAudio([[from, from + 0.1]]));
      expect(levels.some((level) => level >= SILENCE_LEVEL)).toBe(true);
    },
  );

  it("开始计时的时刻错开一点也一样（页面打开后的第一次和“再试一次”不同）", () => {
    for (const offset of [0, 0.03, 0.11, 0.2]) {
      const levels = readForTenSeconds(fakeAudio([[5.1 + offset, 5.2 + offset]]), offset);
      expect(levels.some((level) => level >= SILENCE_LEVEL)).toBe(true);
    }
  });

  it("只算上次读数以来的声音：短音过去以后读数回到零，不拖着", () => {
    const levels = readForTenSeconds(fakeAudio([[5.1, 5.2]]));
    expect(levels[21]).toBe(0); // 第 5.5 秒
    expect(levels[19]).toBe(0); // 第 5.0 秒
  });

  it("全程没有声音：每次都是零", () => {
    expect(readForTenSeconds(fakeAudio([])).every((level) => level === 0)).toBe(true);
  });

  it("定时器被拖慢（两次读数隔 0.6 秒）：窗口够长，中间的短音照样读得到", () => {
    const audio = fakeAudio([[5.05, 5.15]]);
    audio.clock.now = 5;
    audio.meter.read();
    audio.clock.now = 5.6;
    expect(audio.meter.read()).toBeGreaterThanOrEqual(SILENCE_LEVEL);
  });
});

describe("回看多长", () => {
  it("音频时钟没走：至少看 512 个采样点（和原来一样）", () => {
    expect(samplesSince(0, RATE)).toBe(512);
    expect(samplesSince(-1, RATE)).toBe(512);
  });

  it("隔 250 毫秒：看 250 毫秒再多一点", () => {
    expect(samplesSince(0.25, RATE)).toBe(12_000 + 256);
    expect(samplesSince(0.25, 44_100)).toBe(11_025 + 256);
  });

  it("不超过音量表留着的长度；48 kHz 和 96 kHz 下窗口都长于 250 毫秒", () => {
    expect(samplesSince(5, RATE)).toBe(WINDOW_SAMPLES);
    expect(WINDOW_SAMPLES / 48_000).toBeGreaterThan(0.25);
    expect(WINDOW_SAMPLES / 96_000).toBeGreaterThan(0.25);
  });

  it("峰值只看最后 count 个采样点，换算和原来相同（偏移 64 以上是满格）", () => {
    const data = new Uint8Array(1000).fill(128);
    data[100] = 128 + 64;
    data[990] = 128 - 32;
    expect(peakLevel(data, 20)).toBe(0.5);
    expect(peakLevel(data, 1000)).toBe(1);
    expect(peakLevel(data, 5)).toBe(0);
    expect(peakLevel(data, 5000)).toBe(1);
  });
});
