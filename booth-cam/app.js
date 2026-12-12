// Tipsy Tinsel iPad Photo Booth: a single static page, no laptop needed.
// The iPad's front camera and screen do everything: peace sign (or the red button) starts a
// 5-second countdown, the photo uploads to the party gallery, and a QR code lets the guest
// open it on their own phone.
//
// Open .../Tipsy-Tinsel/booth-cam/ in Safari. The upload function only takes photos during the
// party window (and up to a photo cap), so no key is needed in the link.
//
// URL options (all optional):
//   ?mirror=0 | ?mirror=1      turn mirroring off or on (or tap Flip on the booth screen)
//   ?rotate=90                 rotate the camera image 0 | 90 | 180 | 270
//   ?countdown=3               countdown seconds (default 5)
//   ?test=1                    use a stand-in picture instead of the camera (for checking the page)

import qrcode from './qrcode.mjs';

const params = new URLSearchParams(location.search);
const TEST_MODE = params.get('test') === '1';

const CLOUD = {
  functionUrl: 'https://hegsthidkjwfhfwdzzhp.supabase.co/functions/v1/booth-upload',
  photoPrefix: 'https://hegsthidkjwfhfwdzzhp.supabase.co/storage/v1/object/public/tipsy-tinsel-booth/photos/',
  galleryUrl: 'https://dee3creative-ship-it.github.io/Tipsy-Tinsel/booth/#ANI2uK82VetIJgAbc2J3rr',
  waitMs: 9000, // how long a guest waits for the upload before we show the gallery QR instead
};

function savedMirror() {
  try { return localStorage.getItem('tt-booth-mirror'); } catch (_) { return null; }
}

const CONFIG = {
  lite: false,
  viewMaxLong: 1920, // on-screen preview, long side in pixels
  renderFps: 60,
  snowCount: 150,
  numHands: 2,
  recogMaxSide: 640,
  maxMainThreadShare: 0.5,
  title: params.get('title') || 'Tipsy Tinsel',
  subtitle: params.get('subtitle') || 'Happy Holidays 2026',
  rotate: [0, 90, 180, 270].includes(Number(params.get('rotate'))) ? Number(params.get('rotate')) : 0,
  // Mirror like a mirror by default. The Flip button on screen switches it and the iPad remembers.
  mirror: params.has('mirror') ? params.get('mirror') !== '0' : savedMirror() !== '0',
  captureLong: 1920, // saved photo, long side in pixels; the short side follows the screen shape
  detectIntervalMs: 100,
  holdMs: 800,
  missGraceMs: 150,
  victoryMinScore: 0.6,
  countdownFrom: Math.min(10, Math.max(1, Number(params.get('countdown')) || 5)),
  reviewMs: 24000, // time on the QR screen; Done ends it sooner
  cameraWaitMs: 6000, // how long to wait for the first camera picture before trying again
};
const LITE = false;

const TASKS_VISION_VERSION = '0.10.14';
const VISION_BUNDLE_URL = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${TASKS_VISION_VERSION}/vision_bundle.mjs`;
const VISION_WASM_URL = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${TASKS_VISION_VERSION}/wasm`;
const GESTURE_MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/gesture_recognizer/gesture_recognizer/float16/1/gesture_recognizer.task';

const $ = (id) => document.getElementById(id);
const video = $('video');
const view = $('view');
const viewCtx = view.getContext('2d');
const hud = $('hud');
const holdBar = $('hold');
const holdFill = $('holdFill');
const snapBtn = $('snap');
const countdownEl = $('countdown');
const flashEl = $('flash');
const resultEl = $('result');
const resultPhoto = $('resultPhoto');
const resultQr = $('resultQr');
const qrTitle = $('qrTitle');
const qrSub = $('qrSub');
const resultBarFill = $('resultBarFill');
const doneBtn = $('done');
const statusEl = $('status');
const startEl = $('start');
const startBtn = $('startBtn');
const startNote = $('startNote');
const queueEl = $('queue');

let state = 'idle'; // idle | countdown | capturing | review
let recognizer = null;
let holdStartedAt = 0;
let lastVictoryAt = 0;
let lastFrameTime = performance.now();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// An older booth link stored a key on this iPad; it's no longer used.
try { localStorage.removeItem('tt-booth-key'); } catch (_) { /* private mode */ }

// ---------------------------------------------------------------- status
let statusTimer = 0;
function setStatus(text, ms = 0) {
  statusEl.textContent = text;
  statusEl.classList.toggle('show', Boolean(text));
  clearTimeout(statusTimer);
  if (text && ms) statusTimer = setTimeout(() => statusEl.classList.remove('show'), ms);
}

// ---------------------------------------------------------------- camera
let stream = null;
async function openStream() {
  const chain = [
    { facingMode: 'user', width: { ideal: 1920 }, height: { ideal: 1080 } },
    { facingMode: 'user' },
    true,
  ];
  let lastErr;
  for (const v of chain) {
    try {
      return await navigator.mediaDevices.getUserMedia({ video: v, audio: false });
    } catch (err) {
      lastErr = err;
      if (err && (err.name === 'NotAllowedError' || err.name === 'SecurityError')) throw err;
    }
  }
  throw lastErr;
}

function stopCamera() {
  if (stream) stream.getTracks().forEach((t) => t.stop());
  stream = null;
  video.srcObject = null;
}

// Resolves true once the camera is sending a picture, or false after ms. On iPad (above all
// from the home-screen icon) loadeddata or play() can fail to fire, so this also polls.
function waitForPicture(ms) {
  return new Promise((resolve) => {
    let done = false;
    const hasPicture = () => video.readyState >= 2 && video.videoWidth > 0;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(poll);
      video.removeEventListener('loadeddata', check);
      video.removeEventListener('playing', check);
      resolve(ok);
    };
    const check = () => { if (hasPicture()) finish(true); };
    video.addEventListener('loadeddata', check);
    video.addEventListener('playing', check);
    const poll = setInterval(check, 200);
    const timer = setTimeout(() => finish(hasPicture()), ms);
    check();
  });
}

async function startCamera() {
  if (TEST_MODE) return useTestPicture();
  for (let attempt = 1; attempt <= 2; attempt++) {
    stopCamera();
    stream = await openStream();
    video.muted = true;
    video.setAttribute('playsinline', '');
    video.srcObject = stream;
    // Don't wait on play(): on iPad its promise can hang. waitForPicture decides.
    try {
      const p = video.play();
      if (p && p.catch) p.catch((err) => console.warn('video.play()', err));
    } catch (err) { console.warn('video.play()', err); }
    if (await waitForPicture(CONFIG.cameraWaitMs)) return;
    console.warn(`Camera sent no picture (try ${attempt})`);
  }
  stopCamera();
  throw Object.assign(new Error('no picture from the camera'), { name: 'NoPicture' });
}

function cameraLive() {
  if (TEST_MODE) return true;
  return Boolean(stream && stream.getVideoTracks().some((t) => t.readyState === 'live'));
}

// Test mode: a painted stand-in "guest" so layout, upload and QR can be checked without a camera.
let testSource = null;
function useTestPicture() {
  const c = document.createElement('canvas');
  c.width = 720;
  c.height = 1280;
  const g = c.getContext('2d');
  const bg = g.createLinearGradient(0, 0, 0, 1280);
  bg.addColorStop(0, '#2b4a6f');
  bg.addColorStop(1, '#0f1f33');
  g.fillStyle = bg;
  g.fillRect(0, 0, 720, 1280);
  g.fillStyle = '#f1c27d';
  g.beginPath(); g.arc(360, 520, 150, 0, Math.PI * 2); g.fill();
  g.fillStyle = '#c0c0c0';
  g.fillRect(170, 690, 380, 520);
  g.fillStyle = '#222';
  g.beginPath(); g.arc(305, 500, 16, 0, Math.PI * 2); g.arc(415, 500, 16, 0, Math.PI * 2); g.fill();
  g.font = 'bold 54px sans-serif';
  g.textAlign = 'center';
  g.fillStyle = '#fff';
  g.fillText('TEST GUEST', 360, 300);
  testSource = c;
}

// Draws the camera image mirrored, rotated and cropped to cover W x H.
function drawCamera(ctx, W, H) {
  const src = testSource || video;
  const vw = testSource ? testSource.width : video.videoWidth;
  const vh = testSource ? testSource.height : video.videoHeight;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, W, H);
  if (!vw || !vh) return;
  const sideways = CONFIG.rotate % 180 !== 0;
  const srcW = sideways ? vh : vw;
  const srcH = sideways ? vw : vh;
  const scale = Math.max(W / srcW, H / srcH);
  ctx.save();
  ctx.translate(W / 2, H / 2);
  if (CONFIG.mirror && !testSource) ctx.scale(-1, 1);
  ctx.rotate((CONFIG.rotate * Math.PI) / 180);
  ctx.drawImage(src, (-vw * scale) / 2, (-vh * scale) / 2, vw * scale, vh * scale);
  ctx.restore();
}


// Small, upright (unmirrored) copy of the camera for the gesture model. Feeding a small canvas
// instead of the full video frame keeps the per-detection cost low on slow phones.
const recogCanvas = document.createElement('canvas');
const recogCtx = recogCanvas.getContext('2d');
function recognitionInput() {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (CONFIG.rotate === 0 && Math.max(vw, vh) <= CONFIG.recogMaxSide) return video;
  const sideways = CONFIG.rotate % 180 !== 0;
  const scale = Math.min(1, CONFIG.recogMaxSide / Math.max(vw, vh));
  const w = Math.round((sideways ? vh : vw) * scale);
  const h = Math.round((sideways ? vw : vh) * scale);
  if (recogCanvas.width !== w || recogCanvas.height !== h) {
    recogCanvas.width = w;
    recogCanvas.height = h;
  }
  recogCtx.save();
  recogCtx.translate(w / 2, h / 2);
  recogCtx.rotate((CONFIG.rotate * Math.PI) / 180);
  recogCtx.drawImage(video, (-vw * scale) / 2, (-vh * scale) / 2, vw * scale, vh * scale);
  recogCtx.restore();
  return recogCanvas;
}

// ---------------------------------------------------------------- snowfall
const flakes = [];
function initSnow() {
  flakes.length = 0;
  for (let i = 0; i < CONFIG.snowCount; i++) flakes.push(makeFlake(true));
}
function makeFlake(anywhere) {
  const depth = Math.random();
  return {
    x: Math.random(),
    y: anywhere ? Math.random() : -0.03,
    r: 3 + depth * 9, // radius in 1080-wide units
    speed: 0.035 + depth * 0.09, // screen heights per second
    drift: 0.008 + Math.random() * 0.02,
    phase: Math.random() * Math.PI * 2,
    wobble: 0.6 + Math.random() * 1.4,
    alpha: 0.45 + depth * 0.5,
  };
}
function updateSnow(dt) {
  const t = performance.now() / 1000;
  for (let i = 0; i < flakes.length; i++) {
    const f = flakes[i];
    f.y += f.speed * dt;
    f.x += Math.sin(t * f.wobble + f.phase) * f.drift * dt;
    if (f.y > 1.03) flakes[i] = makeFlake(false);
    if (f.x < -0.02) f.x += 1.04;
    if (f.x > 1.02) f.x -= 1.04;
  }
}
// One pre-rendered soft flake, stamped with drawImage (far cheaper than a gradient per flake).
const flakeSprite = (() => {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d');
  const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  grad.addColorStop(0, 'rgba(255,255,255,1)');
  grad.addColorStop(0.55, 'rgba(255,255,255,.75)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 64, 64);
  return c;
})();

function drawSnow(ctx, W, H) {
  const s = Math.min(W, H) / 1080; // scale by the short side so portrait and landscape match
  ctx.save();
  for (const f of flakes) {
    const r = f.r * s;
    ctx.globalAlpha = f.alpha;
    ctx.drawImage(flakeSprite, f.x * W - r, f.y * H - r, r * 2, r * 2);
  }
  ctx.restore();
}

// ---------------------------------------------------------------- holiday frame
function roundRectPath(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawLeaf(ctx, x, y, len, angle, s) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(angle);
  const w = len * 0.42;
  ctx.beginPath();
  ctx.moveTo(0, 0);
  // scalloped holly edge
  const points = 4;
  for (let i = 1; i <= points; i++) {
    const px = (len * i) / points;
    const cx = (len * (i - 0.5)) / points;
    const bulge = Math.sin((Math.PI * (i - 0.5)) / points) * w;
    ctx.quadraticCurveTo(cx, -bulge * 1.25, px, -Math.sin((Math.PI * i) / points) * w * 0.55);
  }
  for (let i = points - 1; i >= 0; i--) {
    const px = (len * i) / points;
    const cx = (len * (i + 0.5)) / points;
    const bulge = Math.sin((Math.PI * (i + 0.5)) / points) * w;
    ctx.quadraticCurveTo(cx, bulge * 1.25, px, Math.sin((Math.PI * i) / points) * w * 0.55);
  }
  ctx.closePath();
  const g = ctx.createLinearGradient(0, -w, 0, w);
  g.addColorStop(0, '#2f9e5a');
  g.addColorStop(1, '#0e5a32');
  ctx.fillStyle = g;
  ctx.fill();
  ctx.lineWidth = 3 * s;
  ctx.strokeStyle = '#08381f';
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(len * 0.05, 0);
  ctx.lineTo(len * 0.92, 0);
  ctx.strokeStyle = 'rgba(200,255,210,.55)';
  ctx.lineWidth = 2.5 * s;
  ctx.stroke();
  ctx.restore();
}

function drawBerry(ctx, x, y, r) {
  const g = ctx.createRadialGradient(x - r * 0.35, y - r * 0.35, r * 0.1, x, y, r);
  g.addColorStop(0, '#ff8a8a');
  g.addColorStop(0.35, '#e0182f');
  g.addColorStop(1, '#7a0010');
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fill();
}

function drawHolly(ctx, x, y, s, flip) {
  const dir = flip ? -1 : 1;
  const len = 120 * s;
  drawLeaf(ctx, x, y, len, flip ? Math.PI - 0.35 : 0.35, s);
  drawLeaf(ctx, x, y, len, flip ? Math.PI / 2 + 0.35 : Math.PI / 2 - 0.35, s);
  drawLeaf(ctx, x, y, len * 0.85, flip ? Math.PI * 0.75 : Math.PI * 0.25, s);
  drawBerry(ctx, x + dir * 6 * s, y + 6 * s, 17 * s);
  drawBerry(ctx, x + dir * 30 * s, y + 4 * s, 15 * s);
  drawBerry(ctx, x + dir * 14 * s, y + 30 * s, 15 * s);
}

function drawLights(ctx, W, b, s) {
  const colors = ['#ffffff', '#dfe7f0', '#fff6e0', '#cfd9e6']; // silver and warm-white bulbs
  const left = b + 40 * s;
  const right = W - b - 40 * s;
  const y0 = b + 8 * s;
  const sag = 38 * s;
  const spans = Math.max(4, Math.round((right - left) / (240 * s))); // more bulbs on a wide (landscape) frame
  const spanW = (right - left) / spans;
  ctx.lineWidth = 4 * s;
  ctx.strokeStyle = '#4a5059';
  ctx.beginPath();
  for (let i = 0; i < spans; i++) {
    const x1 = left + i * spanW;
    const x2 = x1 + spanW;
    if (i === 0) ctx.moveTo(x1, y0);
    ctx.quadraticCurveTo((x1 + x2) / 2, y0 + sag * 2, x2, y0);
  }
  ctx.stroke();
  let n = 0;
  for (let i = 0; i < spans; i++) {
    for (let k = 1; k <= 4; k++) {
      const t = k / 5;
      const x1 = left + i * spanW;
      const x = x1 + spanW * t;
      const y = y0 + 2 * t * (1 - t) * sag * 2;
      const c = colors[n++ % colors.length];
      const glow = ctx.createRadialGradient(x, y + 22 * s, 0, x, y + 22 * s, 42 * s);
      glow.addColorStop(0, c + 'aa');
      glow.addColorStop(1, c + '00');
      ctx.fillStyle = glow;
      ctx.beginPath();
      ctx.arc(x, y + 22 * s, 42 * s, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#2b2b2b';
      ctx.fillRect(x - 7 * s, y, 14 * s, 10 * s);
      ctx.fillStyle = c;
      ctx.beginPath();
      ctx.ellipse(x, y + 24 * s, 11 * s, 17 * s, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = 'rgba(255,255,255,.75)';
      ctx.beginPath();
      ctx.ellipse(x - 3.5 * s, y + 18 * s, 3 * s, 6 * s, 0, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

function fitText(ctx, text, maxWidth, startPx, fontTemplate) {
  let px = startPx;
  ctx.font = fontTemplate(px);
  while (ctx.measureText(text).width > maxWidth && px > 10) {
    px -= 2;
    ctx.font = fontTemplate(px);
  }
  return px;
}

function drawFrame(ctx, W, H) {
  const s = Math.min(W, H) / 1080; // scale by the short side so portrait and landscape match
  const b = 54 * s; // border thickness

  // Silver border: brushed-silver base with darker silver diagonal stripes, clipped to the border ring.
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, W, H);
  ctx.rect(b, b, W - 2 * b, H - 2 * b);
  ctx.clip('evenodd');
  const base = ctx.createLinearGradient(0, 0, W, H);
  base.addColorStop(0, '#f4f6f8');
  base.addColorStop(0.5, '#d5dae0');
  base.addColorStop(1, '#f4f6f8');
  ctx.fillStyle = base;
  ctx.fillRect(0, 0, W, H);
  const stripeFill = ctx.createLinearGradient(0, 0, W, H);
  stripeFill.addColorStop(0, '#a9b0b9');
  stripeFill.addColorStop(0.5, '#7d858f');
  stripeFill.addColorStop(1, '#a9b0b9');
  ctx.fillStyle = stripeFill;
  const stripe = 34 * s;
  for (let x = -H; x < W + H; x += stripe * 2) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x + stripe, 0);
    ctx.lineTo(x + stripe + H, H);
    ctx.lineTo(x + H, H);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();

  // Bright silver and dark pewter inner trim
  const silver = ctx.createLinearGradient(0, 0, W, H);
  silver.addColorStop(0, '#ffffff');
  silver.addColorStop(0.5, '#9aa2ac');
  silver.addColorStop(1, '#ffffff');
  ctx.lineWidth = 10 * s;
  ctx.strokeStyle = silver;
  ctx.strokeRect(b + 5 * s, b + 5 * s, W - 2 * b - 10 * s, H - 2 * b - 10 * s);
  ctx.lineWidth = 4 * s;
  ctx.strokeStyle = '#3a3f47';
  ctx.strokeRect(b + 12 * s, b + 12 * s, W - 2 * b - 24 * s, H - 2 * b - 24 * s);

  // String lights across the top
  drawLights(ctx, W, b, s);

  // Mistletoe in the top corners
  drawHolly(ctx, b + 40 * s, b + 40 * s, s, false);
  drawHolly(ctx, W - b - 40 * s, b + 40 * s, s, true);
}

const frameCache = new Map(); // "WxH" -> canvas (one for the screen, one for the 1080x1920 photo)
function getFrame(W, H) {
  const key = `${W}x${H}`;
  let c = frameCache.get(key);
  if (!c) {
    c = document.createElement('canvas');
    c.width = W;
    c.height = H;
    drawFrame(c.getContext('2d'), W, H);
    drawStamp(c.getContext('2d'), W, H);
    if (frameCache.size > 3) frameCache.clear();
    frameCache.set(key, c);
  }
  return c;
}

// ---------------------------------------------------------------- "Tipsy Tinsel '26" stamp
// Silver italic wordmark, angled in the bottom-right corner. Baked into
// every saved photo (and shown live). Font: Playfair Display Italic (SIL OFL), served with the page.
const STAMP_TEXT = 'Tipsy Tinsel ’26';
const STAMP_FAMILY = 'TipsyStamp';
let stampFontReady = Promise.resolve();
try {
  const face = new FontFace(STAMP_FAMILY, "url('playfair-display-italic.woff2') format('woff2')", { style: 'italic', weight: '400' });
  document.fonts.add(face);
  stampFontReady = face.load().then(() => frameCache.clear()).catch((err) => console.warn('Stamp font failed, using Georgia', err));
} catch (_) { /* very old browser: Georgia italic fallback */ }

function drawStamp(ctx, W, H) {
  const s = Math.min(W, H) / 1080; // scale by the short side so portrait and landscape match
  const b = 54 * s;
  const right = W - b - 64 * s;
  const baseline = H - b - 165 * s; // the angled text's low left end still clears the bottom border
  const font = (px) => `italic 400 ${px}px ${STAMP_FAMILY}, Georgia, "Times New Roman", serif`;
  const px = fitText(ctx, STAMP_TEXT, 640 * s, 104 * s, font);
  ctx.save();
  ctx.translate(right, baseline);
  ctx.rotate((-9 * Math.PI) / 180);
  ctx.font = font(px);
  ctx.textAlign = 'right';
  ctx.textBaseline = 'alphabetic';
  const w = ctx.measureText(STAMP_TEXT).width;
  const silver = ctx.createLinearGradient(-w, -px, 0, 0);
  silver.addColorStop(0, '#9da4ae');
  silver.addColorStop(0.45, '#d9dde3');
  silver.addColorStop(1, '#ffffff');
  // Soft dark glow so the thin strokes read on bright or busy backgrounds
  ctx.fillStyle = 'rgba(40, 10, 32, .9)';
  for (const [blur, alpha] of [[22, 0.8], [7, 0.9]]) {
    ctx.shadowColor = `rgba(20, 6, 18, ${alpha})`;
    ctx.shadowBlur = blur * s;
    ctx.shadowOffsetY = 4 * s;
    ctx.fillText(STAMP_TEXT, 0, 0);
  }
  ctx.shadowColor = 'transparent';
  ctx.lineWidth = 3 * s;
  ctx.strokeStyle = 'rgba(40, 10, 32, .55)';
  ctx.strokeText(STAMP_TEXT, 0, 0);
  ctx.fillStyle = silver;
  ctx.fillText(STAMP_TEXT, 0, 0);
  ctx.restore();
}

// ---------------------------------------------------------------- display loop
const stage = $('stage');

// Fill the whole screen (portrait or landscape iPad) and expose its size to CSS.
function layoutStage() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  stage.style.width = `${w}px`;
  stage.style.height = `${h}px`;
  const root = document.documentElement.style;
  root.setProperty('--ch', `${Math.min(h, (w * 16) / 9) / 100}px`); // text and buttons keep their 9:16 size
  root.setProperty('--cw', `${Math.min(w, (h * 9) / 16) / 100}px`);
  root.setProperty('--sh', `${h / 100}px`);
  root.setProperty('--sw', `${w / 100}px`);
}

function resizeView() {
  layoutStage();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const sw = stage.clientWidth;
  const sh = stage.clientHeight || 1;
  // Long side at most CONFIG.viewMaxLong pixels, same shape as the screen.
  const k = Math.min(1, CONFIG.viewMaxLong / (Math.max(sw, sh) * dpr)) * dpr;
  const w = Math.max(1, Math.round(sw * k));
  const h = Math.max(1, Math.round(sh * k));
  if (view.width !== w || view.height !== h) {
    view.width = w;
    view.height = h;
  }
}

// Photo size: long side CONFIG.captureLong pixels, same shape as the screen (portrait or landscape).
function captureSize() {
  const sw = stage.clientWidth || 9;
  const sh = stage.clientHeight || 16;
  const L = CONFIG.captureLong;
  return sh >= sw ? [Math.round((L * sw) / sh), L] : [L, Math.round((L * sh) / sw)];
}

let lastRenderAt = 0;
function renderLoop(now) {
  requestAnimationFrame(renderLoop);
  if (state === 'review' || state === 'capturing') return;
  if (now - lastRenderAt < 1000 / CONFIG.renderFps - 2) return;
  const dt = Math.min(0.1, (now - lastFrameTime) / 1000);
  lastFrameTime = now;
  lastRenderAt = now;
  updateSnow(dt);
  const W = view.width;
  const H = view.height;
  drawCamera(viewCtx, W, H);
  drawSnow(viewCtx, W, H);
  viewCtx.drawImage(getFrame(W, H), 0, 0);
}

// ---------------------------------------------------------------- gesture detection
let usingDelegate = '';
let createRecognizer = null;
let detectCostMs = 0; // smoothed cost of one recognizeForVideo call
let lastTimestamp = 0;

function hasWebGL2() {
  try {
    const c = document.createElement('canvas');
    return Boolean(c.getContext('webgl2'));
  } catch (_) {
    return false;
  }
}

async function loadGestureRecognizer() {
  setStatus('Loading peace-sign detector…');
  try {
    const { FilesetResolver, GestureRecognizer } = await import(VISION_BUNDLE_URL);
    const fileset = await FilesetResolver.forVisionTasks(VISION_WASM_URL);
    createRecognizer = async (delegate) => {
      const r = await GestureRecognizer.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: GESTURE_MODEL_URL, delegate },
        runningMode: 'VIDEO',
        numHands: CONFIG.numHands,
      });
      usingDelegate = delegate;
      return r;
    };
    // The GPU delegate needs WebGL2; old Adreno GPUs often lack it or have it blocklisted.
    if (hasWebGL2()) {
      try {
        recognizer = await createRecognizer('GPU');
      } catch (gpuErr) {
        console.warn('GPU delegate failed, using CPU', gpuErr);
      }
    }
    if (!recognizer) recognizer = await createRecognizer('CPU');
    setStatus(`✌️ Peace-sign detector ready (${usingDelegate}${LITE ? ', lite' : ''})`, 3000);
    scheduleDetection(0);
  } catch (err) {
    console.error('Gesture recognizer failed to load', err);
    setStatus('Gesture detector offline. Tap the red button to take photos.');
  }
}

function setHold(progress) {
  holdBar.classList.toggle('active', progress > 0);
  holdFill.style.width = `${Math.round(progress * 100)}%`;
}

// Detection runs on its own timer, separate from drawing. The gap between runs grows with the
// measured cost so detection never takes more than maxMainThreadShare of the main thread, which
// keeps the countdown and snow smooth on a Snapdragon 410.
function scheduleDetection(delay) {
  setTimeout(detectGesture, Math.max(0, delay));
}

function currentInterval() {
  return Math.max(CONFIG.detectIntervalMs, detectCostMs / CONFIG.maxMainThreadShare);
}

async function detectGesture() {
  if (!recognizer) return;
  if (state !== 'idle' || video.readyState < 2 || document.hidden) {
    scheduleDetection(250);
    return;
  }

  const t0 = performance.now();
  const ts = Math.max(t0, lastTimestamp + 1); // MediaPipe needs strictly increasing timestamps
  lastTimestamp = ts;
  let result;
  try {
    result = recognizer.recognizeForVideo(recognitionInput(), ts);
  } catch (err) {
    console.error('recognizeForVideo failed', err);
    if (usingDelegate === 'GPU' && createRecognizer) {
      // GPU contexts can be created and then fail at first use on old drivers.
      try {
        recognizer.close();
      } catch (_) {
        /* already broken */
      }
      recognizer = null;
      setStatus('Switching detector to CPU…');
      try {
        recognizer = await createRecognizer('CPU');
        setStatus('✌️ Peace-sign detector ready (CPU)', 3000);
      } catch (cpuErr) {
        console.error('CPU delegate failed too', cpuErr);
        setStatus('Gesture detector offline. Tap the red button to take photos.');
        return;
      }
    }
    scheduleDetection(500);
    return;
  }
  const cost = performance.now() - t0;
  detectCostMs = detectCostMs ? detectCostMs * 0.8 + cost * 0.2 : cost;

  const now = performance.now();
  const victory = (result.gestures || []).some(
    (hand) => hand[0] && hand[0].categoryName === 'Victory' && hand[0].score >= CONFIG.victoryMinScore
  );
  // On a slow device one dropped frame lasts longer, so the grace window scales with the interval.
  const grace = Math.max(CONFIG.missGraceMs, currentInterval() * 1.5);
  if (victory) {
    if (!holdStartedAt) holdStartedAt = now;
    lastVictoryAt = now;
  } else if (holdStartedAt && now - lastVictoryAt > grace) {
    holdStartedAt = 0;
  }

  const progress = holdStartedAt ? Math.min(1, (now - holdStartedAt) / CONFIG.holdMs) : 0;
  setHold(progress);
  if (progress >= 1) startSequence();

  scheduleDetection(currentInterval() - cost);
}

// ---------------------------------------------------------------- audio
let audioCtx = null;
let noiseBuffer = null;

function ensureAudio() {
  if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  if (audioCtx.state === 'suspended') audioCtx.resume();
  return audioCtx;
}

function getNoiseBuffer(ctx) {
  if (!noiseBuffer) {
    noiseBuffer = ctx.createBuffer(1, Math.floor(ctx.sampleRate * 0.1), ctx.sampleRate);
    const data = noiseBuffer.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
  }
  return noiseBuffer;
}

function tick(final = false) {
  const ctx = ensureAudio();
  const t = ctx.currentTime;
  const o = ctx.createOscillator();
  const g = ctx.createGain();
  o.type = 'sine';
  o.frequency.value = final ? 1320 : 880;
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(0.3, t + 0.01);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 0.18);
  o.connect(g).connect(ctx.destination);
  o.start(t);
  o.stop(t + 0.2);
}

function jingle(ctx, t, level) {
  const out = ctx.createGain();
  out.gain.setValueAtTime(level, t);
  out.gain.exponentialRampToValueAtTime(0.0001, t + 0.28);
  out.connect(ctx.destination);
  for (const f of [2637, 3520, 4699, 5920]) {
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = 'triangle';
    o.frequency.value = f * (0.97 + Math.random() * 0.06);
    g.gain.value = 0.22;
    o.connect(g).connect(out);
    o.start(t);
    o.stop(t + 0.3);
  }
  const n = ctx.createBufferSource();
  n.buffer = getNoiseBuffer(ctx);
  const bp = ctx.createBiquadFilter();
  bp.type = 'bandpass';
  bp.frequency.value = 7500;
  bp.Q.value = 1.2;
  const ng = ctx.createGain();
  ng.gain.value = 0.5;
  n.connect(bp).connect(ng).connect(out);
  n.start(t);
}

function chime(ctx, t) {
  [1047, 1319, 1568, 2093].forEach((f, i) => {
    const st = t + i * 0.12;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, st);
    g.gain.exponentialRampToValueAtTime(0.25, st + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0001, st + 1.6);
    g.connect(ctx.destination);
    for (const [mult, amp] of [[1, 1], [2.76, 0.3], [5.4, 0.12]]) {
      const o = ctx.createOscillator();
      const og = ctx.createGain();
      o.type = 'sine';
      o.frequency.value = f * mult;
      og.gain.value = amp;
      o.connect(og).connect(g);
      o.start(st);
      o.stop(st + 1.7);
    }
  });
}

function sleighBells() {
  const ctx = ensureAudio();
  const t0 = ctx.currentTime + 0.02;
  for (let i = 0; i < 18; i++) jingle(ctx, t0 + i * 0.09 + Math.random() * 0.02, i % 2 ? 0.16 : 0.26);
  chime(ctx, t0 + 1.75);
}

function speakHoHoHo() {
  if (!('speechSynthesis' in window)) return;
  const u = new SpeechSynthesisUtterance('Ho, ho, ho!');
  u.pitch = 0.55;
  u.rate = 0.8;
  u.volume = 1;
  const voices = speechSynthesis.getVoices().filter((v) => /^en/i.test(v.lang));
  const deep = voices.find((v) => /(male|david|daniel|alex|fred|george|guy|mark|james|ryan)/i.test(v.name));
  if (deep || voices[0]) u.voice = deep || voices[0];
  speechSynthesis.cancel();
  speechSynthesis.speak(u);
}

function fallbackHoHoHo() {
  sleighBells();
  speakHoHoHo();
}

// A recorded "Ho, ho, ho" (santa-hohoho.mp3 next to this page) sounds far better than the
// built-in voice. It is loaded once into Web Audio during the Start tap so Safari lets it play later.
let santaBuffer = null;
let santaLoading = null;
function loadSanta() {
  if (santaLoading) return santaLoading;
  const ctx = ensureAudio();
  santaLoading = fetch('santa-hohoho.mp3?v=6')
    .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(`santa ${r.status}`))))
    .then((buf) => new Promise((resolve, reject) => ctx.decodeAudioData(buf, resolve, reject)))
    .then((decoded) => { santaBuffer = decoded; })
    .catch((err) => { console.warn('No Santa recording, using the built-in voice', err); });
  return santaLoading;
}

function playHoHoHo() {
  if (!santaBuffer) return fallbackHoHoHo();
  const ctx = ensureAudio();
  const src = ctx.createBufferSource();
  src.buffer = santaBuffer;
  const g = ctx.createGain();
  g.gain.value = 1;
  src.connect(g).connect(ctx.destination);
  src.start(ctx.currentTime + 0.02);
}

// Safari only plays sound after a tap; this runs inside the Start tap.
function unlockAudio() {
  const ctx = ensureAudio();
  const b = ctx.createBuffer(1, 1, 22050);
  const s = ctx.createBufferSource();
  s.buffer = b;
  s.connect(ctx.destination);
  s.start(0);
  loadSanta();
  if ('speechSynthesis' in window) {
    speechSynthesis.getVoices();
    const u = new SpeechSynthesisUtterance(' ');
    u.volume = 0;
    speechSynthesis.speak(u);
  }
}

// ---------------------------------------------------------------- QR codes (drawn here, no internet needed)
function qrDataUrl(text) {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const margin = 3;
  const cell = Math.max(4, Math.floor(600 / (n + margin * 2)));
  const size = (n + margin * 2) * cell;
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, size, size);
  g.fillStyle = '#000';
  for (let r = 0; r < n; r++) {
    for (let col = 0; col < n; col++) {
      if (qr.isDark(r, col)) g.fillRect((col + margin) * cell, (r + margin) * cell, cell, cell);
    }
  }
  return c.toDataURL('image/png');
}

// ---------------------------------------------------------------- upload queue
// Every photo is kept on the iPad (IndexedDB) until the upload succeeds, so a Wi-Fi hiccup or a
// reload never loses one. Uploads run one at a time and retry on their own.
const DB_NAME = 'tt-booth';
let dbPromise = null;
function db() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore('pending', { keyPath: 'id' });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}
async function dbOp(mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const tx = d.transaction('pending', mode);
    const out = fn(tx.objectStore('pending'));
    tx.oncomplete = () => resolve(out && 'result' in out ? out.result : undefined);
    tx.onerror = () => reject(tx.error);
  });
}
const pendingPut = (item) => dbOp('readwrite', (s) => s.put(item)).catch(() => {});
const pendingDelete = (id) => dbOp('readwrite', (s) => s.delete(id)).catch(() => {});
const pendingAll = () => dbOp('readonly', (s) => s.getAll()).catch(() => []);

const memoryQueue = new Map(); // id -> {id, bytes, takenAt} (also covers private mode with no IndexedDB)
const waiters = new Map(); // id -> resolve(url)
let uploading = false;
let retryDelay = 0;
let cloudOk = null; // null unknown, true working, false failing
let cloudProblem = '';

function updateQueueBadge() {
  const n = memoryQueue.size;
  queueEl.textContent = n ? `☁️ ${n} photo${n === 1 ? '' : 's'} waiting to upload` : '';
  queueEl.classList.toggle('show', n > 0 && state === 'idle');
}

async function uploadOne(item) {
  const res = await fetch(CLOUD.functionUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'image/jpeg' },
    body: item.bytes,
    signal: AbortSignal.timeout ? AbortSignal.timeout(45000) : undefined,
  });
  let data = {};
  try { data = await res.json(); } catch (_) { /* not JSON */ }
  if (res.status === 401 || res.status === 403) {
    const err = new Error('closed');
    err.fatal = true;
    throw err;
  }
  if (!res.ok || !data.ok || typeof data.url !== 'string' || !data.url.startsWith(CLOUD.photoPrefix)) {
    throw new Error(`upload failed (${res.status})`);
  }
  return data.url;
}

let retryTimer = 0;
function retryNow() {
  clearTimeout(retryTimer);
  retryTimer = 0;
  retryDelay = 0;
  pumpQueue();
}

async function pumpQueue() {
  if (uploading || retryTimer) return;
  uploading = true;
  while (memoryQueue.size) {
    const item = [...memoryQueue.values()].sort((a, b) => a.takenAt.localeCompare(b.takenAt))[0];
    try {
      const url = await uploadOne(item);
      memoryQueue.delete(item.id);
      await pendingDelete(item.id);
      cloudOk = true;
      cloudProblem = '';
      retryDelay = 0;
      const w = waiters.get(item.id);
      if (w) { waiters.delete(item.id); w(url); }
      updateQueueBadge();
    } catch (err) {
      console.warn('Upload failed, will retry', err);
      uploading = false;
      cloudOk = false;
      cloudProblem = err.fatal ? 'closed' : 'network';
      if (err.fatal) {
        setStatus('Photos are not uploading: the party upload window is closed or the gallery is full.');
        return;
      }
      retryDelay = Math.min(60000, retryDelay ? retryDelay * 2 : 4000);
      retryTimer = setTimeout(() => { retryTimer = 0; pumpQueue(); }, retryDelay);
      return;
    }
  }
  uploading = false;
}

// Saves the photo to the queue and waits up to waitMs for its cloud link.
async function savePhoto(blob) {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const item = { id, bytes: await blob.arrayBuffer(), takenAt: new Date().toISOString() };
  memoryQueue.set(id, item);
  await pendingPut(item);
  updateQueueBadge();
  const got = new Promise((resolve) => waiters.set(id, resolve));
  if (!uploading) retryNow();
  const url = await Promise.race([got, sleep(CLOUD.waitMs).then(() => '')]);
  if (!url) waiters.delete(id);
  return url;
}

async function restoreQueue() {
  const items = await pendingAll();
  for (const it of items || []) memoryQueue.set(it.id, it);
  updateQueueBadge();
  if (memoryQueue.size) pumpQueue();
}

async function checkCloud() {
  try {
    const res = await fetch(CLOUD.functionUrl, { cache: 'no-store' });
    if (res.status === 401 || res.status === 403) return 'closed';
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.ok) return 'ok';
    return 'down';
  } catch (_) {
    return 'down';
  }
}

window.addEventListener('online', retryNow);

// ---------------------------------------------------------------- capture sequence
function snap() {
  if (!started) return begin();
  startSequence();
}

async function startSequence() {
  if (state !== 'idle') return; // ignore triggers while busy
  state = 'countdown';
  await Promise.race([stampFontReady, sleep(2000)]);
  holdStartedAt = 0;
  setHold(0);
  hud.classList.add('hidden');
  $('flip').hidden = true;
  queueEl.classList.remove('show');

  for (let n = CONFIG.countdownFrom; n >= 1; n--) {
    countdownEl.textContent = String(n);
    countdownEl.classList.remove('tick');
    void countdownEl.offsetWidth;
    countdownEl.classList.add('tick');
    tick(n === 1);
    await sleep(1000);
  }
  countdownEl.textContent = '';
  countdownEl.classList.remove('tick');
  await capture();
}

const PHOTO_TYPE = 'image/jpeg';
const PHOTO_QUALITY = 0.9;
function canvasToPhotoBlob(canvas) {
  return new Promise((resolve, reject) => {
    if (!canvas.toBlob) {
      fetch(canvas.toDataURL(PHOTO_TYPE, PHOTO_QUALITY)).then((r) => r.blob()).then(resolve, reject);
      return;
    }
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Photo encode failed'))), PHOTO_TYPE, PHOTO_QUALITY);
  });
}

let previewUrl = '';
function renderPhoto() {
  const [W, H] = captureSize();
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const ctx = c.getContext('2d');
  drawCamera(ctx, W, H);
  drawSnow(ctx, W, H);
  ctx.drawImage(getFrame(W, H), 0, 0);
  return c;
}

let reviewTimer = 0;
let reviewDone = null;
async function capture() {
  state = 'capturing';
  const shot = renderPhoto();

  flashEl.classList.remove('go');
  void flashEl.offsetWidth;
  flashEl.classList.add('go');
  playHoHoHo();

  const blob = await canvasToPhotoBlob(shot);
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = URL.createObjectURL(blob);
  resultPhoto.src = previewUrl;
  resultQr.hidden = true;
  resultQr.removeAttribute('src');
  qrTitle.textContent = 'Saving your photo…';
  qrSub.textContent = 'One sec, elf magic in progress';
  resultBarFill.style.transition = 'none';
  resultBarFill.style.width = '100%';
  doneBtn.hidden = true;
  await sleep(250);
  resultEl.hidden = false;

  let url = '';
  try {
    url = await savePhoto(blob);
  } catch (err) {
    console.error('Save failed', err);
  }
  if (url) {
    resultQr.src = qrDataUrl(url);
    qrTitle.textContent = 'Scan to get your photo!';
    qrSub.textContent = 'Point your phone camera here, then press and hold the photo to save it';
  } else {
    resultQr.src = qrDataUrl(CLOUD.galleryUrl);
    qrTitle.textContent = 'Your photo is on its way';
    qrSub.textContent = cloudProblem === 'closed'
      ? 'Scan for the party gallery. (Photos are not uploading: the upload window is closed.)'
      : "The Wi-Fi is slow, so scan for the party gallery. Your photo shows up there in a minute or two.";
  }
  resultQr.hidden = false;
  doneBtn.hidden = false;

  state = 'review';
  void resultBarFill.offsetWidth;
  resultBarFill.style.transition = `width ${CONFIG.reviewMs}ms linear`;
  resultBarFill.style.width = '0%';
  await new Promise((resolve) => {
    reviewDone = resolve;
    reviewTimer = setTimeout(resolve, CONFIG.reviewMs);
  });
  clearTimeout(reviewTimer);
  reviewDone = null;
  resetBooth();
}

function resetBooth() {
  resultEl.hidden = true;
  resultPhoto.removeAttribute('src');
  if (previewUrl) {
    URL.revokeObjectURL(previewUrl);
    previewUrl = '';
  }
  hud.classList.remove('hidden');
  $('flip').hidden = false;
  holdStartedAt = 0;
  lastVictoryAt = 0;
  setHold(0);
  state = 'idle';
  lastRenderAt = 0;
  updateQueueBadge();
}

// ---------------------------------------------------------------- startup
let started = false;
let wakeLock = null;

async function keepAwake() {
  try {
    if ('wakeLock' in navigator && document.visibilityState === 'visible') {
      wakeLock = await navigator.wakeLock.request('screen');
    }
  } catch (_) { /* Auto-Lock setting still applies */ }
}

function goFullscreen() {
  const el = document.documentElement;
  const fn = el.requestFullscreen || el.webkitRequestFullscreen;
  if (fn && !(document.fullscreenElement || document.webkitFullscreenElement)) {
    try {
      const p = fn.call(el);
      if (p && p.catch) p.catch(() => {});
    } catch (_) { /* not allowed here; fine */ }
  }
}

async function begin() {
  if (started) return;
  started = true;
  // Everything that needs a tap on iPad happens right here, inside the tap.
  unlockAudio();
  goFullscreen();
  startBtn.disabled = true;
  startNote.textContent = 'Turning on the camera…';
  try {
    if (!TEST_MODE && (!window.isSecureContext || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia)) {
      throw Object.assign(new Error('no camera API'), { name: 'NoCamera' });
    }
    await startCamera();
  } catch (err) {
    console.error('Camera failed', err);
    started = false;
    startBtn.disabled = false;
    if (err.name === 'NotAllowedError') {
      startNote.textContent = 'The camera is blocked. In Settings > Apps > Safari > Camera, choose Ask or Allow, then reload this page.';
    } else if (err.name === 'NoPicture') {
      startNote.textContent = 'The camera turned on but sent no picture. Tap Start again. If it happens again, swipe the booth closed and open it again.';
    } else {
      startNote.textContent = `The camera didn't start (${err.name || err.message}). Close other camera apps, then tap Start again.`;
    }
    return;
  }
  startEl.hidden = true;
  document.body.classList.add('running');
  keepAwake();
  if (!TEST_MODE) loadGestureRecognizer();
  else setStatus('Test mode: stand-in picture, no peace-sign detection', 4000);
}

// iPad camera stops when the screen sleeps or Safari goes to the background; bring it back.
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState !== 'visible' || !started) return;
  keepAwake();
  if (!uploading) retryNow();
  if (!cameraLive()) {
    try {
      await startCamera();
    } catch (err) {
      setStatus('Camera stopped. Reload the page to turn it back on.');
    }
  }
});

startBtn.addEventListener('click', begin);
snapBtn.addEventListener('click', (e) => { e.stopPropagation(); snap(); });
doneBtn.addEventListener('click', () => { if (reviewDone) reviewDone(); });
$('flip').addEventListener('click', (e) => {
  e.stopPropagation();
  CONFIG.mirror = !CONFIG.mirror;
  try { localStorage.setItem('tt-booth-mirror', CONFIG.mirror ? '1' : '0'); } catch (_) { /* private mode */ }
  $('flip').setAttribute('aria-pressed', String(CONFIG.mirror));
});
$('flip').setAttribute('aria-pressed', String(CONFIG.mirror));
window.addEventListener('keydown', (e) => {
  if (e.code === 'Space' || e.code === 'Enter') {
    e.preventDefault();
    snap();
  }
});
window.addEventListener('resize', resizeView);
window.addEventListener('orientationchange', () => setTimeout(resizeView, 300));
if ('speechSynthesis' in window && speechSynthesis.addEventListener) {
  speechSynthesis.addEventListener('voiceschanged', () => speechSynthesis.getVoices());
}

async function init() {
  initSnow();
  resizeView();
  requestAnimationFrame(renderLoop);
  if ($('galleryQr')) $('galleryQr').src = qrDataUrl(CLOUD.galleryUrl);
  restoreQueue();
  const cloud = await checkCloud();
  if (cloud === 'ok') {
    startNote.textContent = '✓ Connected to the party gallery. Tap Start, then allow the camera.';
  } else if (cloud === 'closed') {
    startNote.textContent = "⚠️ The party gallery isn't taking photos right now (outside party hours or full).";
  } else {
    startNote.textContent = "⚠️ Can't reach the party gallery right now. Photos will be kept on this iPad and upload once the Wi-Fi works.";
  }
}

init();
