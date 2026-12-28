// The watcher's delay control.
//
// A spectator watching a game two people are playing in the same room has one
// problem a live stream cannot solve: the board arrives before the players have
// finished reacting, so a watcher learns what is about to happen a half-second
// early and can spoil it out loud. `watchDelay` is the control for that - hold
// the board back 0, 30 or 60 seconds and the watcher is behind the room instead
// of ahead of it.
//
// The delay is applied here, in the browser, and only here. Nothing about it is
// a server fact: the log is delivered as it is committed, and this file decides
// when a delivered event is allowed onto the screen. That keeps the stream honest
// (nothing is buffered server-side on a spectator's behalf, so a watcher who
// disconnects costs the table nothing) and makes the choice per-tab, which is the
// only sensible scope: two watchers at one table may want different delays.
//
// The queue holds events in arrival order with the seq the server gave them, so
// releasing is a matter of playing them in order and never reordering anything.
// A gap the server created (a `stream.dropped`) is caught up the same way as a
// live one, just later.

/** One delayed event, kept in arrival order with the server's own seq. */
interface Queued {
  at: number;
  apply: () => void;
  seq: number;
  stream: string;
}

export class WatchDelay {
  private seconds = 0;
  private queue: Queued[] = [];
  private timer: number | undefined = undefined;
  /** The selector's own element, so the control can be repainted by `main.ts`. */
  private readonly select: HTMLElement | null;
  /**
   * Painted whenever the QUEUE changes, which is not the same moments a
   * projection arrives: an event is held here (`schedule`) and the whole queue
   * is released when the delay is turned off (`releaseAll`), and neither waits
   * for a board repaint. `main.ts` supplies it, because the line it paints is
   * the page's note furniture and not this class's.
   */
  private readonly onPaint: () => void;

  constructor(selectId: string, onPaint: () => void = () => {}) {
    this.select = document.getElementById(selectId);
    this.onPaint = onPaint;
    if (this.select instanceof HTMLSelectElement) {
      const saved = sessionStorage.getItem("watchDelay");
      const stored = Number(saved);
      if (saved !== null && Number.isFinite(stored) && stored >= 0 && stored <= 300) {
        this.seconds = stored;
        this.select.value = `${stored}`;
      }
      this.select.addEventListener("change", () => {
        this.set(this.select instanceof HTMLSelectElement ? Number(this.select.value) : 0);
      });
    }
  }

  getSeconds(): number {
    return this.seconds;
  }

  set(seconds: number): void {
    const clamped = Math.max(0, Math.min(300, Math.trunc(Number(seconds) || 0)));
    this.seconds = clamped;
    // The delay choice is a preference about watching, not a credential, so
    // `sessionStorage` is allowed: invariant 4 reserves storage for the session
    // token, and this is per-tab state that dies with the tab.
    try {
      sessionStorage.setItem("watchDelay", `${clamped}`);
    } catch {
      // A browser with storage disabled still gets the delay; it just resets on reload.
    }
    if (this.select instanceof HTMLSelectElement) {
      this.select.value = `${clamped}`;
    }
    if (clamped === 0) {
      // Turning the delay off must release everything held, or a watcher who was
      // 60 seconds behind would stay 60 seconds behind forever.
      this.releaseAll();
    }
    this.onPaint();
  }

  /**
   * Hand an event to the screen: now, if no delay is set; otherwise after the
   * chosen hold. `apply` must be idempotent enough to run exactly once, which is
   * why the caller passes a closure that owns the seq bookkeeping.
   */
  schedule(apply: () => void, seq: number, stream = ""): void {
    if (this.seconds === 0) {
      apply();
      return;
    }
    const item = { at: Date.now() + this.seconds * 1000, apply, seq, stream };
    // Preserve arrival order across streams, but keep each stream's own seq
    // order when a late event arrives. Numeric seq values are not comparable
    // across table and game streams.
    const before = this.queue.findIndex((q) => q.stream === stream && q.seq > seq);
    if (before === -1) {
      this.queue.push(item);
    } else {
      this.queue.splice(before, 0, item);
    }
    this.arm();
    this.onPaint();
  }

  /** How far behind the screen is right now, for the "30s behind" line. */
  pending(): number {
    return this.queue.length;
  }

  private arm(): void {
    if (this.queue.length === 0) {
      clearInterval(this.timer);
      this.timer = undefined;
      return;
    }
    const soonest = Math.min(...this.queue.map((q) => q.at));
    const wait = Math.max(50, soonest - Date.now());
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.releaseDue();
      this.arm();
    }, wait);
  }

  private releaseDue(): void {
    const now = Date.now();
    const due = this.queue.filter((q) => q.at <= now);
    if (due.length === 0) {
      return;
    }
    this.queue = this.queue.filter((q) => q.at > now);
    for (const q of due) {
      q.apply();
    }
    this.onPaint();
  }

  releaseAll(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    const held = this.queue;
    this.queue = [];
    if (held.length === 0) {
      return;
    }
    for (const q of held) {
      q.apply();
    }
    this.onPaint();
  }

  /** A stream was dropped: nothing queued behind the gap can be trusted. */
  clear(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.queue = [];
    this.onPaint();
  }
}
