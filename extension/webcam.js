// CP Proctor — Webcam Monitor
// Loads TinyFaceDetector + a tiny 68-point landmark model from files bundled
// inside the extension (chrome.runtime.getURL, NOT a CDN — CDN fetches are
// blocked by MV3 CSP), then runs a two-stage flow:
//   1. Calibration — checks lighting is good enough before the contest starts.
//   2. Monitoring — face presence, multiple faces, and gaze/head-turn
//      detection, reported through the same pipeline as URL/fullscreen violations.

const statusEl = document.getElementById("status");
const video = document.getElementById("video");
const overlay = document.getElementById("overlay");
const flagBanner = document.getElementById("flagBanner");
const calibrationScreen = document.getElementById("calibrationScreen");
const monitorScreen = document.getElementById("monitorScreen");
const lightMeterFill = document.getElementById("lightMeterFill");
const lightMeterLabel = document.getElementById("lightMeterLabel");
const beginBtn = document.getElementById("beginBtn");
const perfStatsEl = document.getElementById("perfStats");

// --- Workaround for a face-api.js / TensorFlow.js URL bug ---
// The library's URL parser only recognizes "http://"/"https://". For
// "chrome-extension://" it collapses the double slash into one, producing an
// invalid URL that fetch() rejects. Models are fetched manually below, but
// face-api's internals still call fetch in some code paths, so keep the shim.
const nativeFetch = window.fetch.bind(window);
window.fetch = (url, init) => {
  if (typeof url === "string" && url.startsWith("chrome-extension:/") && !url.startsWith("chrome-extension://")) {
    url = url.replace("chrome-extension:/", "chrome-extension://");
  }
  return nativeFetch(url, init);
};

// ===== Tuning constants =====
const DETECT_INTERVAL_MS = 1000;
const NO_FACE_STREAK_THRESHOLD = 5;       // ~5s of no face before flagging
const MULTI_FACE_STREAK_THRESHOLD = 2;    // ~2s of multiple faces
const GAZE_STREAK_THRESHOLD = 4;          // ~4s of sustained looking-away
const LIGHT_BAD_STREAK_THRESHOLD = 15;    // ~15s of unusable light => treat as camera obscured
const RE_FLAG_COOLDOWN_MS = 15000;        // don't spam the same violation
const MAX_CONSECUTIVE_ERRORS = 5;         // detection failures before reporting CAMERA_LOST

// Lighting thresholds (0-255 average luminance).
const LIGHT_MIN = 60;
const LIGHT_MAX = 235;
const LIGHT_GOOD_MIN = 80;
const LIGHT_GOOD_MAX = 220;

// Gaze / head-turn thresholds: a 2D landmark-ratio head-pose proxy, NOT iris
// tracking. Tuned from the author's own measured values: resting/forward sits
// around 0.93-1.16, genuine turns reached 0.68-0.78 one way and 1.36-1.98 the
// other. (Small, single-person sample — see README "Known limitations".)
const GAZE_HORIZONTAL_RATIO_LOW = 0.80;
const GAZE_HORIZONTAL_RATIO_HIGH = 1.35;
const GAZE_VERTICAL_DROP_RATIO = 1.7;

let noFaceStreak = 0;
let multiFaceStreak = 0;
let gazeAwayStreak = 0;
let lightBadStreak = 0;
let noFaceFlaggedAt = 0;
let multiFaceFlaggedAt = 0;
let gazeFlaggedAt = 0;
let currentLightLevel = null;
let monitoring = false;
let stopped = false;
let consecutiveErrors = 0;
let cameraStream = null;

// ===== Perf instrumentation =====
const PERF_WINDOW = 60;        // rolling window shown on screen
const PERF_EXPORT_MAX = 3600;  // samples kept for CSV export
const perf = { window: [], all: [] };

function percentile(sortedAsc, p) {
  if (!sortedAsc.length) return 0;
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil((p / 100) * sortedAsc.length) - 1));
  return sortedAsc[idx];
}

function recordPerf(ms) {
  perf.window.push(ms);
  if (perf.window.length > PERF_WINDOW) perf.window.shift();
  perf.all.push({ t: Date.now(), ms });
  if (perf.all.length > PERF_EXPORT_MAX) perf.all.shift();

  if (perfStatsEl) {
    const sorted = [...perf.window].sort((a, b) => a - b);
    const avg = sorted.reduce((a, b) => a + b, 0) / sorted.length;
    perfStatsEl.textContent =
      `detect loop: ${ms.toFixed(0)}ms (avg ${avg.toFixed(0)}, p95 ${percentile(sorted, 95).toFixed(0)}, ` +
      `max ${sorted[sorted.length - 1].toFixed(0)} over ${sorted.length} frames)`;
  }
}

function exportPerfCsv() {
  const rows = ["frame,timestamp_ms,detect_loop_ms"];
  perf.all.forEach((s, i) => rows.push(`${i},${s.t},${s.ms.toFixed(2)}`));
  const blob = new Blob([rows.join("\n")], { type: "text/csv" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `cp-proctor-frame-times-${Date.now()}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

(function addExportButton() {
  if (!perfStatsEl) return;
  const b = document.createElement("button");
  b.textContent = "Export frame timings (CSV)";
  b.style.cssText = "margin-top:6px;font-size:11px;padding:4px 8px;cursor:pointer;";
  b.addEventListener("click", exportPerfCsv);
  perfStatsEl.insertAdjacentElement("afterend", b);
})();

// ===== UI helpers =====
function setStatus(msg, cls) {
  statusEl.textContent = msg;
  statusEl.className = cls || "";
}
function showFlag(msg) {
  flagBanner.textContent = msg;
  flagBanner.style.display = "block";
}
function clearFlag() {
  flagBanner.style.display = "none";
}

function reportViolation(type, details) {
  try {
    const p = chrome.runtime.sendMessage({ type, data: { ...details, client_sent_at: Date.now() } });
    if (p && p.catch) p.catch(() => {});
  } catch (e) { console.error("[CP Proctor] could not reach background:", e); }
}

// ===== Model loading (manual — works around loadFromUri in chrome-extension://) =====
async function loadModelManual(net, folderPrefix) {
  const manifestUrl = chrome.runtime.getURL(`models/${folderPrefix}-weights_manifest.json`);
  const shardUrl = chrome.runtime.getURL(`models/${folderPrefix}-shard1`);

  const manifestRes = await nativeFetch(manifestUrl);
  const manifest = await manifestRes.json();
  const shardRes = await nativeFetch(shardUrl);
  const shardBuffer = await shardRes.arrayBuffer();

  const weightMap = await faceapi.tf.io.decodeWeights(shardBuffer, manifest[0].weights);
  await net.loadFromWeightMap(weightMap);
}

async function loadModels() {
  try {
    setStatus("Loading face detection model…");
    await loadModelManual(faceapi.nets.tinyFaceDetector, "tiny_face_detector_model");
    setStatus("Loading landmark model…");
    await loadModelManual(faceapi.nets.faceLandmark68TinyNet, "face_landmark_68_tiny_model");
    setStatus("Models loaded — starting camera…", "ok");
  } catch (err) {
    console.error("[CP Proctor] Model load failed:", err);
    setStatus("Model load failed: " + err.message, "error");
    throw err;
  }
}

function onCameraEnded() {
  if (stopped) return;
  stopped = true;
  setStatus("Camera disconnected", "error");
  showFlag("Camera lost — reconnect and restart the contest");
  if (monitoring) {
    reportViolation("CAMERA_LOST", { reason: "Camera stream ended (device unplugged or permission revoked)" });
  }
}

async function startCamera() {
  try {
    cameraStream = await navigator.mediaDevices.getUserMedia({
      video: { width: 480, height: 360 },
      audio: false
    });
    const track = cameraStream.getVideoTracks()[0];
    if (track) track.addEventListener("ended", onCameraEnded);
    video.srcObject = cameraStream;
    return new Promise((resolve) => { video.onloadedmetadata = () => resolve(); });
  } catch (err) {
    console.error("[CP Proctor] Camera access failed:", err);
    setStatus("Camera access failed: " + err.message, "error");
    throw err;
  }
}

window.addEventListener("beforeunload", () => {
  if (cameraStream) cameraStream.getTracks().forEach((t) => t.stop());
});

// ===== Lighting =====
const lightCanvas = document.createElement("canvas");
lightCanvas.width = 80;
lightCanvas.height = 60;
const lightCtx = lightCanvas.getContext("2d", { willReadFrequently: true });

function sampleLightLevel() {
  if (!video.videoWidth) return null;
  lightCtx.drawImage(video, 0, 0, lightCanvas.width, lightCanvas.height);
  const { data } = lightCtx.getImageData(0, 0, lightCanvas.width, lightCanvas.height);
  let sum = 0;
  const pixelCount = data.length / 4;
  for (let i = 0; i < data.length; i += 4) {
    sum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
  }
  return sum / pixelCount;
}

function lightQualityLabel(level) {
  if (level < LIGHT_MIN) return { label: "Too dark", cls: "bad" };
  if (level > LIGHT_MAX) return { label: "Too bright / backlit", cls: "bad" };
  if (level < LIGHT_GOOD_MIN || level > LIGHT_GOOD_MAX) return { label: "Marginal", cls: "warn" };
  return { label: "Good", cls: "good" };
}

function updateLightMeter(level) {
  const pct = Math.max(0, Math.min(100, (level / 255) * 100));
  lightMeterFill.style.width = pct + "%";
  const q = lightQualityLabel(level);
  lightMeterLabel.textContent = `${q.label} (${Math.round(level)}/255)`;
  lightMeterLabel.className = q.cls;
  lightMeterFill.className = "fill " + q.cls;
  return q;
}

function runCalibrationLoop() {
  if (monitoring || stopped) return;
  const level = sampleLightLevel();
  if (level != null) {
    currentLightLevel = level;
    const q = updateLightMeter(level);
    beginBtn.disabled = q.cls === "bad";
    beginBtn.title = q.cls === "bad"
      ? "Improve lighting before starting — face detection will be unreliable otherwise"
      : "";
  }
  requestAnimationFrame(runCalibrationLoop);
}

// ===== Gaze estimation from 68-point landmarks =====
function estimateGazeAway(landmarks) {
  const pts = landmarks.positions;
  const leftEyeOuter = pts[36];
  const rightEyeOuter = pts[45];
  const nose = pts[33];
  const chin = pts[8];
  const browProxy = pts[27];

  const distToLeft = Math.hypot(nose.x - leftEyeOuter.x, nose.y - leftEyeOuter.y);
  const distToRight = Math.hypot(nose.x - rightEyeOuter.x, nose.y - rightEyeOuter.y);
  const horizontalRatio = distToLeft / distToRight;

  const eyeLineY = (leftEyeOuter.y + rightEyeOuter.y) / 2;
  const chinDrop = chin.y - eyeLineY;
  const browRise = eyeLineY - browProxy.y;
  // During a head turn foreshortening can shrink browRise toward zero and blow
  // up chinDrop/browRise (seen in testing: ~279 instead of ~1-3). Only trust
  // the vertical check when the denominator is stable.
  const MIN_BROW_RISE_PX = 8;
  const verticalRatio = browRise > MIN_BROW_RISE_PX ? chinDrop / browRise : 1;

  const turnedAway = horizontalRatio < GAZE_HORIZONTAL_RATIO_LOW || horizontalRatio > GAZE_HORIZONTAL_RATIO_HIGH;
  const lookedDown = verticalRatio > GAZE_VERTICAL_DROP_RATIO;
  return { away: turnedAway || lookedDown, horizontalRatio, verticalRatio };
}

function drawDetection(detection, gazeAway) {
  const ctx = overlay.getContext("2d");
  overlay.width = video.videoWidth || 480;
  overlay.height = video.videoHeight || 360;
  ctx.clearRect(0, 0, overlay.width, overlay.height);
  if (!detection) return;
  const { x, y, width, height } = detection.detection.box;
  ctx.strokeStyle = gazeAway ? "#dcdcaa" : "#6a9955";
  ctx.lineWidth = 2;
  ctx.strokeRect(x, y, width, height);
}

// ===== One detection tick =====
// ONE detector pass (detectAllFaces + landmarks). The old code ran
// detectSingleFace().withFaceLandmarks() AND detectAllFaces() every tick —
// two full detector passes per frame for the same information.
async function runDetectionTick() {
  const level = sampleLightLevel();
  if (level != null) currentLightLevel = level;
  const lightBad = currentLightLevel != null && (currentLightLevel < LIGHT_MIN || currentLightLevel > LIGHT_MAX);
  lightBadStreak = lightBad ? lightBadStreak + 1 : 0;

  const options = new faceapi.TinyFaceDetectorOptions({ inputSize: 224 });
  const faces = await faceapi.detectAllFaces(video, options).withFaceLandmarks(true);

  const now = Date.now();
  let gazeAway = false;

  if (faces.length === 0) {
    multiFaceStreak = 0;
    gazeAwayStreak = 0;

    if (lightBad) {
      // Bad light hides faces — don't penalize that... but if it persists
      // (hand/tape over the lens looks exactly like "too dark"), treat it as
      // an obscured camera rather than letting it be a free bypass.
      noFaceStreak = 0;
      if (lightBadStreak >= LIGHT_BAD_STREAK_THRESHOLD) {
        showFlag("Camera obscured or lighting unusable — fix it now");
        if (now - noFaceFlaggedAt > RE_FLAG_COOLDOWN_MS) {
          noFaceFlaggedAt = now;
          reportViolation("FACE_NO_FACE_VIOLATION", {
            reason: "Camera obscured or lighting unusable for a sustained period",
            light_level: currentLightLevel,
            camera_obscured: true
          });
        }
      } else {
        showFlag("Lighting too poor to detect face — adjust lighting");
      }
    } else {
      noFaceStreak++;
      if (noFaceStreak >= NO_FACE_STREAK_THRESHOLD && now - noFaceFlaggedAt > RE_FLAG_COOLDOWN_MS) {
        noFaceFlaggedAt = now;
        showFlag("No face detected");
        reportViolation("FACE_NO_FACE_VIOLATION", {
          reason: "No face detected in webcam for sustained period",
          light_level: currentLightLevel
        });
      }
    }
    drawDetection(null, false);
  } else if (faces.length > 1) {
    multiFaceStreak++;
    noFaceStreak = 0;
    gazeAwayStreak = 0;
    if (multiFaceStreak >= MULTI_FACE_STREAK_THRESHOLD && now - multiFaceFlaggedAt > RE_FLAG_COOLDOWN_MS) {
      multiFaceFlaggedAt = now;
      showFlag("Multiple faces detected");
      reportViolation("FACE_MULTIPLE_VIOLATION", {
        reason: "Multiple faces detected in webcam",
        face_count: faces.length
      });
    }
    drawDetection(null, false);
  } else {
    noFaceStreak = 0;
    multiFaceStreak = 0;

    const gaze = estimateGazeAway(faces[0].landmarks);
    gazeAway = gaze.away;

    if (gazeAway && !lightBad) {
      gazeAwayStreak++;
      if (gazeAwayStreak >= GAZE_STREAK_THRESHOLD && now - gazeFlaggedAt > RE_FLAG_COOLDOWN_MS) {
        gazeFlaggedAt = now;
        showFlag("Looking away from screen");
        reportViolation("GAZE_VIOLATION", {
          reason: "Sustained gaze/head turn away from screen",
          horizontal_ratio: gaze.horizontalRatio,
          vertical_ratio: gaze.verticalRatio
        });
      }
    } else {
      gazeAwayStreak = 0;
      if (!lightBad) clearFlag();
    }
    drawDetection(faces[0], gazeAway);

    if (lightBad) showFlag("Lighting too poor — adjust lighting");
  }
}

// ===== Main loop =====
// A thrown error used to end the loop permanently (and silently). Now every
// tick is wrapped, the loop always reschedules, and repeated failure is
// reported as CAMERA_LOST instead of quietly disabling monitoring.
async function detectLoop() {
  if (stopped) return;
  const frameStart = performance.now();

  try {
    await runDetectionTick();
    consecutiveErrors = 0;
  } catch (err) {
    consecutiveErrors++;
    console.error("[CP Proctor] detection tick failed:", err);
    showFlag("Detection error — retrying…");
    if (consecutiveErrors === MAX_CONSECUTIVE_ERRORS) {
      reportViolation("CAMERA_LOST", {
        reason: "Face detection failed repeatedly",
        error: String((err && err.message) || err)
      });
    }
  }

  const frameMs = performance.now() - frameStart;
  recordPerf(frameMs);
  // Drift-corrected: keep ticks ~1s apart so the streak thresholds mean seconds.
  if (!stopped) setTimeout(detectLoop, Math.max(0, DETECT_INTERVAL_MS - frameMs));
}

// ===== Flow control =====
beginBtn.addEventListener("click", () => {
  monitoring = true;
  calibrationScreen.style.display = "none";
  monitorScreen.style.display = "flex";
  setStatus("Monitoring active", "ok");
  detectLoop();
});

(async function init() {
  try {
    await loadModels();
    await startCamera();
    setStatus("Calibrating lighting…", "ok");
    runCalibrationLoop();
  } catch (err) {
    // status already set by whichever step failed
  }
})();