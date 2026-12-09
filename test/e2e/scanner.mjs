// QR scanner E2E: the shipped Chrome has no BarcodeDetector and no camera, so the
// harness injects both - a fake getUserMedia that plays a rendered QR image, and a
// BarcodeDetector that decodes it. This drives the REAL scanner.ts loop (open ->
// detect -> codeFrom -> onCode -> close) end to end, including the link/code
// extraction and the no-detector / camera-refused fallbacks.
import { createRequire } from "node:module";
import { playwrightChromium, launchOptions, baseUrl, sleep, waitFn, makeTally, repoRoot } from "./env.mjs";
const chromium = playwrightChromium();
const QRCode = createRequire(repoRoot + "/client/node_modules/")("qrcode");

const BASE = baseUrl();

const t = makeTally();
const { ok, bad, check } = t;

async function qrDataUrl(text) {
  return QRCode.toDataURL(text, { errorCorrectionLevel: "M", width: 300, margin: 2 });
}

// The fake camera + detector, installed before the page loads. The detector hands
// back the text we already know (the real decode of a rendered QR is qrcode's job,
// proven separately by hunt-qr.mjs); what is under test is scanner.ts's loop.
function fakeScanner(text, dataUrl, { noDetector = false, cameraRefused = false } = {}) {
  return `
    window.__scanText = ${JSON.stringify(text)};
    window.__scanDataUrl = ${JSON.stringify(dataUrl)};
    if (${noDetector ? "true" : "false"}) {
      delete window.BarcodeDetector;
    } else {
      window.BarcodeDetector = class {
        constructor() {}
        async detect(video) {
          if (!video.__frameUrl) return [];
          return [{ rawValue: window.__scanText, format: "qr_code" }];
        }
      };
    }
    if (${cameraRefused ? "true" : "false"}) {
      navigator.mediaDevices.getUserMedia = () => Promise.reject(new Error("refused"));
    } else {
      navigator.mediaDevices.getUserMedia = async () => {
        const canvas = document.createElement("canvas");
        canvas.width = 300; canvas.height = 300;
        const ctx = canvas.getContext("2d");
        const img = new Image();
        img.src = window.__scanDataUrl;
        await img.decode();
        const draw = () => { ctx.drawImage(img, 0, 0); requestAnimationFrame(draw); };
        draw();
        const stream = canvas.captureStream(5);
        const origPlay = HTMLVideoElement.prototype.play;
        HTMLVideoElement.prototype.play = function () {
          this.__frameUrl = window.__scanDataUrl;
          return origPlay.call(this);
        };
        return stream;
      };
    }
  `;
}

const browser = await chromium.launch(launchOptions());

async function runScan(text, opts = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, permissions: ["camera"] });
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", e => errs.push(e.message));
  const dataUrl = await qrDataUrl(text);
  await page.addInitScript(fakeScanner(text, dataUrl, opts));
  await page.goto(BASE, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#liveList > *", { timeout: 15000 });
  await page.click("#btnScanCode");
  // the pane opens synchronously; capture that state BEFORE any decode can close it
  const paneOpen = await page.evaluate(() => !document.querySelector("#scanPane")?.classList.contains("hidden"));
  await sleep(600);
  return { page, ctx, errs, paneOpen };
}

try {
  // ---- 1. a bare code scans and lands in the door's code box
  {
    const { page, ctx, errs, paneOpen } = await runScan("K7M2-Q9C");
    check(paneOpen, "the scan pane opens");
    const landed = await waitFn(page, () => {
      const inp = document.querySelector("#inpCode");
      return inp && inp.value.includes("K7M2");
    }, 8000);
    check(landed, `a bare code scans into the code box (${await page.evaluate(() => document.querySelector("#inpCode")?.value)})`);
    const paneClosed = await waitFn(page, () => document.querySelector("#scanPane")?.classList.contains("hidden"), 5000);
    check(paneClosed, "the scan pane closes after a decode");
    check(errs.length === 0, `no JS errors (bare code) (${errs.slice(0,2).join("; ") || "none"})`);
    await ctx.close();
  }

  // ---- 2. a full LINK scans and the code is read out of it
  {
    const { page, ctx, errs } = await runScan(`${BASE}/#code=H4TPD7R2H`);
    const landed = await waitFn(page, () => {
      const inp = document.querySelector("#inpCode");
      return inp && inp.value.includes("H4TP");
    }, 8000);
    check(landed, `a link scans and its code is extracted (${await page.evaluate(() => document.querySelector("#inpCode")?.value)})`);
    check(errs.length === 0, `no JS errors (link) (${errs.slice(0,2).join("; ") || "none"})`);
    await ctx.close();
  }

  // ---- 3. a /w/ path link scans too
  {
    const { page, ctx } = await runScan(`${BASE}/w/M2SD0JR`);
    const landed = await waitFn(page, () => {
      const inp = document.querySelector("#inpCode");
      return inp && inp.value.length > 0;
    }, 8000);
    check(landed, `a /w/ link scans (${await page.evaluate(() => document.querySelector("#inpCode")?.value)})`);
    await ctx.close();
  }

  // ---- 4. no BarcodeDetector: the pane says so and offers the paste fallback
  {
    const { page, ctx } = await runScan("K7M2-Q9C", { noDetector: true });
    await waitFn(page, () => {
      const s = document.querySelector("#scanStatus");
      return s && s.textContent.length > 0;
    }, 5000);
    const statusText = await page.evaluate(() => document.querySelector("#scanStatus")?.textContent || "");
    check(/cannot scan|paste/i.test(statusText), `no-detector fallback message shown ("${statusText.slice(0,60)}")`);
    await ctx.close();
  }

  // ---- 5. camera refused: the pane says so
  {
    const { page, ctx } = await runScan("K7M2-Q9C", { cameraRefused: true });
    await waitFn(page, () => {
      const s = document.querySelector("#scanStatus");
      return s && s.textContent.length > 0;
    }, 5000);
    const statusText = await page.evaluate(() => document.querySelector("#scanStatus")?.textContent || "");
    check(/refused|paste/i.test(statusText), `camera-refused fallback message shown ("${statusText.slice(0,60)}")`);
    await ctx.close();
  }

  // ---- 6. the Close button stops the scanner. The pane is a full-screen overlay
  // and the decode loop can close it mid-click, so drive the button through the
  // page and assert the pane's state rather than racing a locator click.
  {
    const { page, ctx } = await runScan("K7M2-Q9C", { noDetector: true });
    await page.evaluate(() => document.querySelector("#btnScanClose")?.click());
    await sleep(400);
    const closed = await page.evaluate(() => document.querySelector("#scanPane")?.classList.contains("hidden"));
    check(closed, "the Close button closes the scan pane");
    await ctx.close();
  }
} catch (e) {
  bad(`exception: ${e.message}`);
} finally {
  await browser.close();
}
process.exit(t.summary());