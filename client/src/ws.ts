// The WebSocket client: one connection, an identity proved in the first frame,
// reconnect with a fresh first frame, and replies matched to the commands that
// asked for them.
//
// Three properties of the server decide this file's shape.
//
// (1) Identity arrives in the first frame body, never in the handshake URL, so
//     a reconnect is just another `enter`/`hello` and no credential can reach
//     the gateway's access log. The first frame must therefore be *built* when a
//     connection opens (a reconnect needs the current `lastSeen`, not the one
//     from the first connection), hence the factory instead of a value.
//
// (2) A socket cannot change which streams it follows after it registers:
//     `openSession` reads the tails for the streams the subscriber named, so
//     asking for a game that does not exist yet fails the whole entry. A client
//     that wants a different game number re-registers, which is what `reopen()`
//     is; `main.ts` calls it when the projection's `gameNo` changes.
//
// (3) An ack does not echo `cmdId` (only a refusal does), so replies are matched
//     in order: the server is a single writer per table and answers each socket's
//     commands in the order they arrived. A refusal that does carry a `cmdId`
//     still waiting is matched to it, which keeps a late refusal from resolving
//     the wrong waiter.

import { newCmdId } from "./cmd.js";

export type Frame = Record<string, unknown>;

/** What a received frame is, to the page: the handshake reply, a command's
 *  answer, or something the server brought on its own. */
export type FrameKind = "session" | "reply" | "push";

export interface SocketSink {
  onFrame(frame: Frame, kind: FrameKind): void;
  /** Human-readable connection state for the status line. */
  onStatus(text: string): void;
}

interface Waiter {
  cmdId: string;
  resolve: (frame: Frame) => void;
  reject: (err: Error) => void;
  timer: number;
}

const REQUEST_TIMEOUT_MS = 15_000;
const BACKOFF_STEPS_MS = [500, 1000, 2000, 4000, 8000, 10_000];

/**
 * A socket that registers itself, keeps itself registered, and hands every frame
 * to one sink. Both the table client and the bot use it, and neither implements
 * any of this.
 */
export class WsSession {
  private ws: WebSocket | null = null;
  private waiters: Waiter[] = [];
  private attempt = 0;
  private timer: number | undefined = undefined;
  private stopped = false;
  /** True between the handshake reply and the next close; sends are gated on it. */
  open = false;

  constructor(
    private readonly url: string,
    private readonly firstFrame: () => Frame,
    private readonly sink: SocketSink,
  ) {}

  connect(): void {
    this.stopped = false;
    this.openSocket();
  }

  /**
   * Drop and re-register, so the next handshake names the streams `firstFrame`
   * now asks for. Used when the table moves to another game.
   */
  reopen(): void {
    this.attempt = 0;
    this.failWaiters("the connection was reopened");
    this.open = false;
    const dead = this.ws;
    this.ws = null;
    if (dead) {
      dead.close();
    }
    if (!this.stopped) {
      this.openSocket();
    }
  }

  close(): void {
    this.stopped = true;
    this.open = false;
    clearTimeout(this.timer);
    this.timer = undefined;
    const dead = this.ws;
    this.ws = null;
    if (dead) {
      dead.close();
    }
  }

  /** Fire and forget: a heartbeat, or a frame whose answer nobody awaits. */
  send(frame: Frame): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(frame));
    }
  }

  /**
   * Send one frame and await its reply. A fresh `cmdId` is generated here
   * because every command this client sends over the socket needs one (the
   * server refuses a command without it) and the reply is matched by it.
   */
  request(frame: Frame, cmdId: string = newCmdId(), timeoutMs: number = REQUEST_TIMEOUT_MS): Promise<Frame> {
    // `Promise.withResolvers` is ES2024 and the container's Node/browser mix is
    // not guaranteed to have it, so the resolver pair is taken by hand.
    let resolve = (_frame: Frame): void => {};
    let reject = (_err: Error): void => {};
    const promise = new Promise<Frame>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      reject(new Error("the socket is not connected"));
      return promise;
    }
    const waiter: Waiter = {
      cmdId,
      resolve,
      reject,
      timer: setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        reject(new Error("the server did not answer that in time"));
      }, timeoutMs),
    };
    this.waiters.push(waiter);
    this.ws.send(JSON.stringify({ ...frame, cmdId }));
    return promise;
  }

  private openSocket(): void {
    this.sink.onStatus(this.attempt === 0 ? "connecting" : `reconnecting (attempt ${this.attempt + 1})`);
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url);
    } catch {
      this.scheduleRetry();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      // Built here rather than at construction, so a reconnect re-registers with
      // the last-seen seq this client actually has by then.
      this.ws?.send(JSON.stringify(this.firstFrame()));
      this.sink.onStatus("waiting for the server to answer");
    };
    ws.onmessage = (ev: MessageEvent) => this.onMessage(String(ev.data));
    ws.onclose = () => {
      const wasWorking = this.open;
      this.open = false;
      this.ws = null;
      this.failWaiters("the connection closed");
      if (this.stopped) {
        this.sink.onStatus("closed");
        return;
      }
      // A connection that never completed its handshake still gets retried: the
      // server closes on a dead credential, and re-entering is the client's only
      // way to find out whether it is dead or the gateway merely blinked.
      if (!wasWorking && this.attempt === 0) {
        this.attempt = 1;
      }
      this.scheduleRetry();
    };
    ws.onerror = () => {
      // `close` always follows an error, and the retry lives there.
    };
  }

  private scheduleRetry(): void {
    const delay = BACKOFF_STEPS_MS[Math.min(this.attempt, BACKOFF_STEPS_MS.length - 1)];
    this.attempt++;
    this.sink.onStatus(`reconnecting in ${Math.round(delay / 1000)}s`);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!this.stopped) {
        this.openSocket();
      }
    }, delay);
  }

  private failWaiters(reason: string): void {
    const list = this.waiters;
    this.waiters = [];
    for (const w of list) {
      clearTimeout(w.timer);
      w.reject(new Error(reason));
    }
  }

  private onMessage(raw: string): void {
    let frame: Frame;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return;
      }
      frame = parsed as Frame;
    } catch {
      return;
    }
    if (typeof frame.ok !== "boolean") {
      // Server-initiated: an event row, `session.taken` or `stream.dropped`.
      this.sink.onFrame(frame, "push");
      return;
    }
    if (frame.type === "session") {
      // A first handshake or a reconnect's: the sink treats them the same, which
      // is what makes a reconnect need no special case anywhere else.
      this.open = true;
      this.attempt = 0;
      this.sink.onFrame(frame, "session");
      return;
    }
    // `ack` and `pong` carry no `cmdId`, so they resolve the oldest waiter (the
    // server is a single writer and answers a socket in arrival order); a refusal
    // that names a `cmdId` still waiting resolves that one.
    const named = typeof frame.cmdId === "string" ? this.waiters.find((w) => w.cmdId === frame.cmdId) : undefined;
    const waiter = named ?? this.waiters.shift();
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.resolve(frame);
      return;
    }
    // A reply nobody is waiting on - an ack that arrived after a reconnect, say.
    // Its projection is still the freshest belief available, so it counts.
    this.sink.onFrame(frame, "reply");
  }
}

/** Open a registered socket and hand everything it receives to one sink. */
export function connectSocket(url: string, firstFrame: () => Frame, sink: SocketSink): WsSession {
  const session = new WsSession(url, firstFrame, sink);
  session.connect();
  return session;
}
