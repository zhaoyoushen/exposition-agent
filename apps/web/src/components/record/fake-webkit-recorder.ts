/**
 * 测试用：照 WebKit 的行为做的麦克风和录音器（EA-DEVICE-05；QA 查的 WebKit 2.44–2.50 和主干源码）。
 *
 * 和 Chromium 不同的一点：**没有调用 `stop()`、轨道先全部结束时，只给一个空数据，再发 stop**，
 * 录到的声音没有了。先调用 `stop()` 就没事：录音器马上变成 inactive，数据隔一会儿才给，这期间关掉轨道
 * 不影响它。不是真的 WebKit，真机行为仍要真机确认。
 */
export const AUDIO = "recorded audio";

type Listener = (event: { data: Blob }) => void;

export class WebkitTrack {
  readyState = "live";
  onended: (() => void) | null = null;
  onmute: (() => void) | null = null;
  onunmute: (() => void) | null = null;
  recorder: WebkitRecorder | null = null;

  /** 页面自己关麦克风：不触发 `ended`。 */
  stop() {
    if (this.readyState === "ended") return;
    this.readyState = "ended";
    this.recorder?.trackEnded();
  }

  /** 系统关掉麦克风（来电），录音器先停、`ended` 事件后到。源码里没有固定的先后，这是坏的那种。 */
  endedBySystem() {
    this.readyState = "ended";
    this.recorder?.trackEnded();
    this.onended?.();
  }
}

export class WebkitStream {
  track = new WebkitTrack();
  getTracks = () => [this.track];
  getAudioTracks = () => [this.track];
}

export class WebkitRecorder {
  static isTypeSupported = () => true;
  state = "inactive";
  mimeType = "audio/mp4";
  ondataavailable: Listener | null = null;
  onstop: (() => void) | null = null;
  /** 真时 stop 事件一直不来，直到测试自己调用 `deliver()`。 */
  static silent = false;
  private lost = false;
  private given = "";

  constructor(private stream: WebkitStream) {
    stream.track.recorder = this;
  }

  start() {
    this.state = "recording";
  }

  stop() {
    if (this.state === "inactive") throw new DOMException("", "InvalidStateError");
    this.state = "inactive";
    if (!WebkitRecorder.silent) this.deliver();
  }

  /** 分块录音途中给出一块；剩下的停止时给。 */
  give(piece: string) {
    this.given += piece;
    this.ondataavailable?.({ data: new Blob([piece]) });
  }

  trackEnded() {
    // `stop()` 之后 WebKit 不再看轨道（架构师读的主干源码），声音不受影响。
    if (this.state === "inactive") return;
    this.lost = true;
    this.state = "inactive";
    this.deliver();
  }

  deliver() {
    window.setTimeout(() => {
      this.ondataavailable?.({
        data: new Blob(this.lost ? [] : [AUDIO.slice(this.given.length)]),
      });
      this.onstop?.();
    }, 5);
  }
}
