// The QR camera scanner: the door's code box gets a tool that creates the
// input instead of only accepting it.
//
// No dependency, on purpose: `BarcodeDetector` ships in Chromium (the Steam
// deck's browser and Chrome both), and the fallback for a browser without it
// is the paste path, which is already a button beside the code box. The
// detector's `rawValue` IS the code - the link the share panel printed carries
// the code in its path or fragment, so a `/w/<code>` or `#code=<code>` URL is
// accepted whole and a bare code is accepted too.
//
// One scan loop on a timer (not rAF: a frame every 250 ms is plenty for a QR
// held still in front of a camera), one canvas, one stream. Cleanup on close,
// on decode, and on pane hide - a camera light that outlives the pane is the
// failure this file exists to prevent.

import { FocusCursor } from "./a11y.js";
import { byId, replaceText, show } from "./display.js";

/** The minimal shape of the shipped `BarcodeDetector` API. */
interface DetectedBarcode {
  rawValue: string;
}
interface BarcodeDetectorLike {
  detect(source: HTMLVideoElement): Promise<DetectedBarcode[]>;
}

declare global {
  interface Window {
    BarcodeDetector?: new (options?: { formats?: string[] }) => BarcodeDetectorLike;
  }
}

let stream: MediaStream | null = null;
let loop: number | undefined = undefined;
let detector: BarcodeDetectorLike | null = null;
let onCode: ((code: string) => void) | null = null;
let focus: FocusCursor | null = null;
let busy = false;
/** One detect in flight, so a slow frame never double-detects. */
let scanning = false;

/** The code out of a scanned value: a bare code, or a link that carries one. */
function codeFrom(value: string): string {
  const trimmed = value.trim();
  const frag = /[#&]code=([^&\s]+)/.exec(trimmed);
  if (frag) {
    return frag[1];
  }
  const path = /\/w\/([^/\s?#]+)/.exec(trimmed);
  if (path) {
    return path[1];
  }

  return trimmed;
}

function stop(): void {
  if (loop !== undefined) {
    clearInterval(loop);
    loop = undefined;
  }
  if (stream !== null) {
    for (const track of stream.getTracks()) {
      track.stop();
    }
    stream = null;
  }
  const video = byId("scanVideo");
  if (video instanceof HTMLVideoElement) {
    video.srcObject = null;
  }
  busy = false;
}

export function closeScanner(): void {
  stop();
  show("scanPane", false);
  if (focus !== null) {
    focus.removeOverlay("scanPane");
  }
}

export function scannerIsOpen(): boolean {
  const pane = byId("scanPane");
  return pane !== null && !pane.classList.contains("hidden");
}

/** The door's scan verb: open the pane, start the camera, hand every decode
 *  to `onCode` and close. */
export function openScanner(onDecode: (code: string) => void, cursor?: FocusCursor): void {
  if (busy) {
    return;
  }
  busy = true;
  onCode = onDecode;
  focus = cursor ?? null;
  show("scanPane", true);
  const status = byId("scanStatus");
  const video = byId("scanVideo");
  if (status) {
    replaceText(status, "starting the camera…");
  }
  if (focus !== null) {
    focus.openOverlay("scanPane", closeScanner);
    const closeBtn = byId("btnScanClose");
    if (closeBtn) {
      closeBtn.focus({ preventScroll: true });
    }
  }
  if (video === null || !(video instanceof HTMLVideoElement)) {
    stop();
    return;
  }
  if (typeof window.BarcodeDetector !== "function") {
    replaceText(status, "this browser cannot scan QR codes - paste the link instead");
    return;
  }
  void (async () => {
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "environment" },
      });
    } catch {
      replaceText(status, "the camera was refused - paste the link instead");
      busy = false;
      return;
    }
    if (!scannerIsOpen()) {
      // Closed while the permission prompt was up.
      stop();
      return;
    }
    video.srcObject = stream;
    try {
      await video.play();
    } catch {
      // Autoplay policies: the pane is focused and visible, so a play() on a
      // muted inline video is allowed; a refusal means the camera died.
    }
    const Detector = window.BarcodeDetector;
    if (typeof Detector === "function") {
      detector = new Detector({ formats: ["qr_code"] });
    }
    replaceText(status, "point the camera at the QR code");
    loop = window.setInterval(() => {
      void (async () => {
        // The detector can be busy when the next tick lands; a second poll
        // while one is in flight would double-detect the same frame.
        if (scanning) {
          return;
        }
        scanning = true;
        try {
          if (detector === null || !scannerIsOpen() || video.readyState < 2) {
            return;
          }
          const found: DetectedBarcode[] = await detector.detect(video);
          const first = found[0];
          if (first === undefined || first.rawValue === "") {
            return;
          }
          const code = codeFrom(first.rawValue);
          const cb = onCode;
          closeScanner();
          if (cb && code !== "") {
            cb(code);
          }
        } catch {
          // A frame the detector refused is a frame, not a failure.
        } finally {
          scanning = false;
        }
      })();
    }, 250);
  })();
}

/** Wire the Close button and the paste fallback. `main.ts` calls this once. */
export function wireScanner(): void {
  const closeBtn = byId("btnScanClose");
  if (closeBtn) {
    closeBtn.addEventListener("click", () => closeScanner());
  }
  const paste = byId("btnScanPaste");
  if (paste) {
    paste.addEventListener("click", () => {
      void (async () => {
        try {
          if (navigator.clipboard && window.isSecureContext) {
            const text = await navigator.clipboard.readText();
            const code = codeFrom(text);
            closeScanner();
            if (code !== "" && onCode !== null) {
              onCode(code);
            }
            return;
          }
        } catch {
          // Denied: the status line already says to paste, and the box is a
          // focus away.
        }
        closeScanner();
      })();
    });
  }
  // A pane hide while the camera is up: the only shapes are the decode (which
  // closes through `closeScanner` itself) and a boot path switching panes.
  const pane = byId("scanPane");
  if (pane) {
    const obs = new MutationObserver(() => {
      if (pane.classList.contains("hidden") && busy) {
        stop();
      }
    });
    obs.observe(pane, { attributes: true, attributeFilter: ["class"] });
  }
}