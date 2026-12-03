// The server-sent-events client, which is the *watcher's* transport.
//
// Watchers get SSE rather than the socket for one reason that matters more than
// elegance: it needs no credential at all. `GET /w/<watchCode>/stream` is
// authorized by the watch code alone - the one code that is allowed in a URL -
// so a spectator's tab holds nothing in storage, sends no token, and cannot leak
// anything a seated player would mind. That is also why the watch screen never
// calls `enter`: nothing here needs a session.
//
// `EventSource` does the reconnecting and replays the `Last-Event-ID` header by
// itself, and the server makes that exact mechanism correct by stamping every
// frame's `id:` with the event's `seq` and ending a resumed stream with a
// `snapshot` frame whose id is the head. The one thing `EventSource` cannot
// recover on its own is a `stream.dropped` (the server cut this connection
// because it could not drain fast enough): the gap between the last frame seen
// and the drop's `seq` has to be re-read from the events route, so it is
// reported out for `main.ts` to catch up by seq.

import type { StreamEvent } from "./types.js";

export interface StreamHandlers {
  /** One event row, in order. */
  onEvent(frame: StreamEvent): void;
  /** The head, with the projection that matches it: the stream's anchor. */
  onSnapshot(seq: number, projection: Record<string, unknown>): void;
  /** The server stopped sending us this range; catch up from `seq`. */
  onDropped(seq: number): void;
  onStatus(text: string): void;
}

export interface StreamHandle {
  close(): void;
}

/**
 * Follow one stream. `gameNo` picks the stream: absent or 0 is the table stream
 * (seats, presence, proposals, game start/end), N is that game's move stream. A
 * watcher follows both, so `main.ts` opens a second handle when the game number
 * changes.
 */
export function openStream(url: string, handlers: StreamHandlers): StreamHandle {
  let closed = false;
  let source: EventSource | null = null;
  try {
    source = new EventSource(url);
  } catch {
    handlers.onStatus("this browser cannot open the live stream");
    return { close(): void {} };
  }
  source.onopen = () => handlers.onStatus("listening");
  source.onerror = () => {
    if (closed) {
      return;
    }
    // `EventSource` handles the retry itself (its readyState says whether it is
    // retrying or gave up), so the honest report is which of those it is doing.
    handlers.onStatus(
      source && source.readyState === EventSource.CONNECTING
        ? "connection lost, retrying"
        : "the stream is closed",
    );
  };
  source.onmessage = (ev: MessageEvent) => {
    let frame: Record<string, unknown>;
    try {
      const parsed = JSON.parse(String(ev.data)) as unknown;
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return;
      }
      frame = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    const type = typeof frame.type === "string" ? frame.type : "";
    if (type === "snapshot") {
      const payload = (frame.payload ?? {}) as Record<string, unknown>;
      handlers.onSnapshot(
        Number(payload.seq ?? frame.seq ?? 0),
        (payload.projection ?? {}) as Record<string, unknown>,
      );
      return;
    }
    if (type === "stream.dropped") {
      const payload = (frame.payload ?? {}) as Record<string, unknown>;
      handlers.onDropped(Number(payload.seq ?? frame.seq ?? 0));
      return;
    }
    handlers.onEvent({
      seq: Number(frame.seq ?? 0),
      ts: Number(frame.ts ?? 0),
      actor: typeof frame.actor === "string" ? frame.actor : "",
      type,
      payload: (frame.payload ?? {}) as Record<string, unknown>,
      stream: typeof frame.stream === "string" ? frame.stream : undefined,
    });
  };
  return {
    close(): void {
      closed = true;
      source?.close();
    },
  };
}
