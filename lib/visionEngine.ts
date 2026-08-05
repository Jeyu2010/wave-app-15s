import { RefObject } from "react";
import { WebView } from "react-native-webview";
import * as FileSystem from "expo-file-system/legacy";
import { ColorProfile, Detection } from "./ballDetector";

// The entire image processing engine runs inside this WebView HTML.
// No pixels ever leave the WebView — only small result objects come back.

export const VISION_ENGINE_HTML = `
<!DOCTYPE html>
<html>
<body>
<canvas id="main"></canvas>
<canvas id="low"></canvas>
<canvas id="med"></canvas>
<canvas id="crop"></canvas>
<script>

const mainCanvas = document.getElementById('main');
const mainCtx = mainCanvas.getContext('2d', { willReadFrequently: true });
const lowCanvas = document.getElementById('low');
const lowCtx = lowCanvas.getContext('2d', { willReadFrequently: true });
const medCanvas = document.getElementById('med');
const medCtx = medCanvas.getContext('2d', { willReadFrequently: true });
const cropCanvas = document.getElementById('crop');
const cropCtx = cropCanvas.getContext('2d', { willReadFrequently: true });

let lastDetections = {};

const MAX_LOST_FRAMES = 10;
const MAX_REASONABLE_DIAMETER_RATIO = 0.35;
const MIN_TRACK_SIZE_RATIO = 0.35;
const MAX_TRACK_SIZE_RATIO = 2.8;
const MIN_TRACK_JUMP_PX = 50;
const MAX_TRACK_JUMP_FRAME_RATIO = 0.28;
const MAX_TRACK_JUMP_DIAMETERS = 10;
const WATER_STRIP_ANGLE_MIN_DEG = -3;
const WATER_STRIP_ANGLE_MAX_DEG = 3;
const WATER_STRIP_LENGTH_RATIO = 0.25;
const WATER_STRIP_THICKNESS_RATIO = 0.012;
const WATER_STRIP_MIN_LENGTH_PX = 120;
const WATER_STRIP_MAX_LENGTH_PX = 260;
const WATER_STRIP_MIN_THICKNESS_PX = 10;
const WATER_STRIP_BALL_EXCLUDE_RADIUS_PX = 20;
const WATER_STRIP_MIN_USABLE_FRACTION = 0.8;
const WATER_STRIP_WHITE_LUMINANCE = 235;
const WATER_STRIP_WHITE_CHROMA = 28;
const WATER_STRIP_COLOR_DISTANCE = 0.16;

function rgbToHsv(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let h = 0;
  if (d !== 0) {
    if (mx === r) h = ((g - b) / d) % 6;
    else if (mx === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h = Math.round(h * 60);
    if (h < 0) h += 360;
  }
  return {
    h: h,
    s: mx === 0 ? 0 : Math.round((d / mx) * 100),
    v: Math.round(mx * 100)
  };
}

// ---- SENSITIVITY PRESETS ----
// hueDilate accepts the pixel's bin plus N neighbors on each side (mod 36,
// so red wraps). Tunables consolidated here so the Low/Med/High button row
// on the register screen can pick a preset without touching the matcher.

const SENSITIVITY_PARAMS = {
  low:  { satExpand: 25, valExpand: 25, hueDilate: 0, scoreThresh: 0.02  },
  med:  { satExpand: 35, valExpand: 35, hueDilate: 1, scoreThresh: 0.01  },
  high: { satExpand: 50, valExpand: 50, hueDilate: 2, scoreThresh: 0.005 },
};

function getSensParams(profile) {
  return SENSITIVITY_PARAMS[profile && profile.sensitivity] || SENSITIVITY_PARAMS.med;
}

// ---- COLOR PROFILING ----
// Build a 36-bin hue histogram from a large sample area

function buildProfile(imageData, cx, cy, radius, sensitivity) {
  const w = imageData.width;
  const h = imageData.height;
  const d = imageData.data;
  const hueHist = new Array(36).fill(0);
  let satMin = 100, satMax = 0, valMin = 100, valMax = 0;
  let count = 0;
  const r2 = radius * radius;

  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      if (dx*dx + dy*dy > r2) continue;
      const px = cx + dx, py = cy + dy;
      if (px < 0 || py < 0 || px >= w || py >= h) continue;
      const i = (py * w + px) * 4;
      const hsv = rgbToHsv(d[i], d[i+1], d[i+2]);
      // Only reject near-pitch-black and near-pure-white pixels — the
      // rest, including subtle ball-surface highlights and shaded sides,
      // belong in the histogram so the matcher learns the full range
      // the ball can look like under varying lighting.
      if (hsv.v < 5 || (hsv.s < 5 && hsv.v > 95)) continue;
      const bin = Math.min(35, Math.floor(hsv.h / 10));
      hueHist[bin] += 1;
      if (hsv.s < satMin) satMin = hsv.s;
      if (hsv.s > satMax) satMax = hsv.s;
      if (hsv.v < valMin) valMin = hsv.v;
      if (hsv.v > valMax) valMax = hsv.v;
      count++;
    }
  }

  if (count === 0) return null;

  // Normalize histogram
  for (let i = 0; i < 36; i++) hueHist[i] /= count;

  // Find peak hue bin
  let peakBin = 0, peakVal = 0;
  for (let i = 0; i < 36; i++) {
    if (hueHist[i] > peakVal) { peakVal = hueHist[i]; peakBin = i; }
  }

  const sp = SENSITIVITY_PARAMS[sensitivity] || SENSITIVITY_PARAMS.med;

  return {
    hueHist: hueHist,
    satRange: [Math.max(satMin - sp.satExpand, 5), Math.min(satMax + sp.satExpand, 100)],
    valRange: [Math.max(valMin - sp.valExpand, 5), Math.min(valMax + sp.valExpand, 100)],
    huePeak: peakBin * 10 + 5,
    sensitivity: sensitivity || 'med'
  };
}

// ---- HISTOGRAM BACKPROJECTION ----
// Score each pixel by how well its hue matches the target histogram

function backproject(imageData, profile) {
  const w = imageData.width;
  const h = imageData.height;
  const d = imageData.data;
  const mask = new Uint8Array(w * h);
  const sp = getSensParams(profile);

  // Tiered matching:
  //   Tier 1 (strong-hue, score > 1.4×threshold): bypass sat/val gates.
  //     Catches sun-glint pixels (low sat) and shadow pixels (low val)
  //     that have the right hue but fall outside the registered sat/val.
  //   Tier 2 (weak-hue, score > threshold): also require sat/val in
  //     range. Same as the pre-change behavior — protects against
  //     false positives when the hue match is ambiguous.
  const strongThresh = sp.scoreThresh * 1.4;

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const hsv = rgbToHsv(d[i], d[i+1], d[i+2]);

      const bin = Math.min(35, Math.floor(hsv.h / 10));

      // Dilated hue match: accept the bin's score OR the max of any
      // neighbor within ±sp.hueDilate bins, wrapped mod 36.
      let score = profile.hueHist[bin];
      for (let dd = 1; dd <= sp.hueDilate; dd++) {
        const left = (bin - dd + 36) % 36;
        const right = (bin + dd) % 36;
        if (profile.hueHist[left]  > score) score = profile.hueHist[left];
        if (profile.hueHist[right] > score) score = profile.hueHist[right];
      }

      if (score > strongThresh) {
        // Tier 1 — accept regardless of sat/val.
        mask[y * w + x] = 1;
      } else if (score > sp.scoreThresh) {
        // Tier 2 — fall back to the strict three-gate check.
        if (hsv.s < profile.satRange[0] || hsv.s > profile.satRange[1]) continue;
        if (hsv.v < profile.valRange[0] || hsv.v > profile.valRange[1]) continue;
        mask[y * w + x] = 1;
      }
    }
  }

  return { mask, width: w, height: h };
}

// ---- MORPHOLOGICAL OPERATIONS ----

function dilate(mask, w, h, radius) {
  const out = new Uint8Array(w * h);
  for (let y = radius; y < h - radius; y++) {
    for (let x = radius; x < w - radius; x++) {
      if (mask[y * w + x]) {
        for (let dy = -radius; dy <= radius; dy++) {
          for (let dx = -radius; dx <= radius; dx++) {
            out[(y+dy) * w + (x+dx)] = 1;
          }
        }
      }
    }
  }
  return out;
}

function erode(mask, w, h, radius) {
  const out = new Uint8Array(w * h);
  for (let y = radius; y < h - radius; y++) {
    for (let x = radius; x < w - radius; x++) {
      let all = true;
      for (let dy = -radius; dy <= radius && all; dy++) {
        for (let dx = -radius; dx <= radius && all; dx++) {
          if (!mask[(y+dy) * w + (x+dx)]) all = false;
        }
      }
      if (all) out[y * w + x] = 1;
    }
  }
  return out;
}

// ---- CONNECTED COMPONENTS (flood fill) ----

function findBlobs(mask, w, h, minSize) {
  const visited = new Uint8Array(w * h);
  const blobs = [];

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!mask[y * w + x] || visited[y * w + x]) continue;

      // BFS flood fill
      const queue = [[x, y]];
      visited[y * w + x] = 1;
      let sumX = 0, sumY = 0, count = 0;
      let minX = w, maxX = 0, minY = h, maxY = 0;

      while (queue.length > 0) {
        const [cx, cy] = queue.shift();
        sumX += cx; sumY += cy; count++;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;

        const neighbors = [[cx-1,cy],[cx+1,cy],[cx,cy-1],[cx,cy+1]];
        for (const [nx, ny] of neighbors) {
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          if (visited[ny * w + nx] || !mask[ny * w + nx]) continue;
          visited[ny * w + nx] = 1;
          queue.push([nx, ny]);
        }
      }

      if (count >= minSize) {
        const bw = maxX - minX + 1;
        const bh = maxY - minY + 1;
        const circularity = count / (Math.PI * (bw/2) * (bh/2));
        const aspectRatio = Math.min(bw, bh) / Math.max(bw, bh);

        // Subpixel centroid — float mean of mask pixels, no rounding.
        // Subpixel diameter from area equivalence: a uniform disk of
        // pixel-area A has effective diameter 2*sqrt(A/π). Replaces the
        // integer-quantized (bw+bh)/2, which stair-steps distance and
        // amplitude estimates by 1 px regardless of the true ball size.
        blobs.push({
          cx: sumX / count,
          cy: sumY / count,
          minX: minX,
          maxX: maxX,
          minY: minY,
          maxY: maxY,
          width: bw,
          height: bh,
          area: count,
          circularity: circularity,
          aspectRatio: aspectRatio,
          diameter: 2 * Math.sqrt(count / Math.PI)
        });
      }
    }
  }

  return blobs;
}

function solve3x3(M, b) {
  for (let col = 0; col < 3; col++) {
    let pivot = col;
    let pivotMag = Math.abs(M[col][col]);
    for (let row = col + 1; row < 3; row++) {
      const mag = Math.abs(M[row][col]);
      if (mag > pivotMag) {
        pivot = row;
        pivotMag = mag;
      }
    }
    if (pivotMag < 1e-9) return null;
    if (pivot !== col) {
      const tmpRow = M[col];
      M[col] = M[pivot];
      M[pivot] = tmpRow;
      const tmpB = b[col];
      b[col] = b[pivot];
      b[pivot] = tmpB;
    }
    for (let row = col + 1; row < 3; row++) {
      const factor = M[row][col] / M[col][col];
      for (let k = col; k < 3; k++) M[row][k] -= factor * M[col][k];
      b[row] -= factor * b[col];
    }
  }

  const x = [0, 0, 0];
  for (let row = 2; row >= 0; row--) {
    let sum = b[row];
    for (let k = row + 1; k < 3; k++) sum -= M[row][k] * x[k];
    x[row] = sum / M[row][row];
  }
  return x;
}

function refineBlobDiameterFromMask(mask, w, h, blob) {
  const cx = blob.cx;
  const cy = blob.cy;
  const areaDiameter = blob.diameter;
  let edgeCount = 0;
  let suu = 0, suv = 0, su1 = 0;
  let svv = 0, sv1 = 0;
  let s11 = 0;
  let rhsU = 0, rhsV = 0, rhs1 = 0;
  const minX = Math.max(0, blob.minX);
  const maxX = Math.min(w - 1, blob.maxX);
  const minY = Math.max(0, blob.minY);
  const maxY = Math.min(h - 1, blob.maxY);

  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      if (!mask[y * w + x]) continue;

      const edge =
        x === 0 ||
        y === 0 ||
        x === w - 1 ||
        y === h - 1 ||
        !mask[y * w + x - 1] ||
        !mask[y * w + x + 1] ||
        !mask[(y - 1) * w + x] ||
        !mask[(y + 1) * w + x];
      if (edge) {
        const u = x + 0.5 - cx;
        const v = y + 0.5 - cy;
        const q = -(u * u + v * v);
        suu += u * u;
        suv += u * v;
        su1 += u;
        svv += v * v;
        sv1 += v;
        s11 += 1;
        rhsU += u * q;
        rhsV += v * q;
        rhs1 += q;
        edgeCount++;
      }
    }
  }

  let circleDiameter = areaDiameter;
  if (edgeCount >= 6) {
    const fit = solve3x3(
      [
        [suu, suv, su1],
        [suv, svv, sv1],
        [su1, sv1, s11],
      ],
      [rhsU, rhsV, rhs1]
    );
    if (fit) {
      const centerU = -fit[0] / 2;
      const centerV = -fit[1] / 2;
      const radiusSq = centerU * centerU + centerV * centerV - fit[2];
      if (radiusSq > 0) circleDiameter = 2 * Math.sqrt(radiusSq);
    }
  }

  const boxDiameter = (blob.width + blob.height) / 2;
  const lo = areaDiameter * 0.7;
  const hi = areaDiameter * 1.35;
  const clampedCircle = Math.max(lo, Math.min(hi, circleDiameter));
  const diameter = 0.45 * areaDiameter + 0.4 * clampedCircle + 0.15 * boxDiameter;

  return Math.max(1, diameter);
}

// ---- WATER STRIP PERIOD SIGNAL ----

function clampValue(value, lo, hi) {
  return Math.max(lo, Math.min(hi, value));
}

function medianValue(values) {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort(function(a, b) { return a - b; });
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

function meanWaterStripBrightness(imageData, centerX, centerY, ballDiameter) {
  const w = imageData.width;
  const h = imageData.height;
  const d = imageData.data;
  const length = clampValue(
    w * WATER_STRIP_LENGTH_RATIO,
    WATER_STRIP_MIN_LENGTH_PX,
    WATER_STRIP_MAX_LENGTH_PX
  );
  const thickness = Math.max(
    WATER_STRIP_MIN_THICKNESS_PX,
    w * WATER_STRIP_THICKNESS_RATIO
  );
  const excludeRadius = Math.max(
    WATER_STRIP_BALL_EXCLUDE_RADIUS_PX,
    Math.max(1, ballDiameter) * 1.5
  );
  const out = [];

  for (
    let angleDeg = WATER_STRIP_ANGLE_MIN_DEG;
    angleDeg <= WATER_STRIP_ANGLE_MAX_DEG;
    angleDeg++
  ) {
    const theta = (angleDeg * Math.PI) / 180;
    const ux = Math.cos(theta);
    const uy = Math.sin(theta);
    const vx = -uy;
    const vy = ux;
    const pixels = [];

    for (let s = -length / 2; s <= length / 2; s += 2) {
      for (let n = -thickness / 2; n <= thickness / 2; n += 2) {
        const x = Math.round(centerX + ux * s + vx * n);
        const y = Math.round(centerY + uy * s + vy * n);
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        const dx = x - centerX;
        const dy = y - centerY;
        if (dx * dx + dy * dy <= excludeRadius * excludeRadius) continue;

        const i = (y * w + x) * 4;
        const r = d[i];
        const g = d[i + 1];
        const b = d[i + 2];
        const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        const total = Math.max(1, r + g + b);
        pixels.push({
          r: r,
          g: g,
          b: b,
          lum: lum,
          rn: r / total,
          gn: g / total,
          bn: b / total
        });
      }
    }

    if (pixels.length > 20) {
      const waterCandidates = pixels.filter(function(pixel) {
        const chroma = Math.max(pixel.r, pixel.g, pixel.b) -
          Math.min(pixel.r, pixel.g, pixel.b);
        return !(
          pixel.lum >= WATER_STRIP_WHITE_LUMINANCE &&
          chroma <= WATER_STRIP_WHITE_CHROMA
        );
      });
      const colorBase = waterCandidates.length > 20
        ? waterCandidates
        : pixels;
      const baseRn = medianValue(colorBase.map(function(pixel) { return pixel.rn; }));
      const baseGn = medianValue(colorBase.map(function(pixel) { return pixel.gn; }));
      const baseBn = medianValue(colorBase.map(function(pixel) { return pixel.bn; }));
      const clean = pixels.filter(function(pixel) {
        const chroma = Math.max(pixel.r, pixel.g, pixel.b) -
          Math.min(pixel.r, pixel.g, pixel.b);
        const nearWhite =
          pixel.lum >= WATER_STRIP_WHITE_LUMINANCE &&
          chroma <= WATER_STRIP_WHITE_CHROMA;
        const colorDistance = Math.sqrt(
          Math.pow(pixel.rn - baseRn, 2) +
          Math.pow(pixel.gn - baseGn, 2) +
          Math.pow(pixel.bn - baseBn, 2)
        );
        return !nearWhite && colorDistance <= WATER_STRIP_COLOR_DISTANCE;
      });
      const usableFraction = clean.length / pixels.length;
      if (
        clean.length <= 20 ||
        usableFraction < WATER_STRIP_MIN_USABLE_FRACTION
      ) {
        continue;
      }

      const luminances = clean.map(function(pixel) { return pixel.lum; });
      const brightness = medianValue(luminances);
      let sumSq = 0;
      for (let i = 0; i < luminances.length; i++) {
        const delta = luminances[i] - brightness;
        sumSq += delta * delta;
      }
      out.push({
        angleDeg: angleDeg,
        brightness: brightness,
        contrast: Math.sqrt(sumSq / clean.length),
        pixels: clean.length,
        usableFraction: usableFraction
      });
    }
  }

  return out;
}

// ---- BEST BLOB SELECTION ----

function predictedDetection(prevDetection, frameIndex) {
  if (!prevDetection) return null;
  const prevFrame = Number.isFinite(prevDetection.frameIndex)
    ? prevDetection.frameIndex
    : frameIndex - 1;
  const dt = Math.max(1, Math.min(5, frameIndex - prevFrame));
  return {
    x: prevDetection.x + (prevDetection.vx || 0) * dt,
    y: prevDetection.y + (prevDetection.vy || 0) * dt,
    dt: dt
  };
}

function blobPassesTrackGate(
  blob,
  prevDetection,
  fullToCanvasX,
  fullToCanvasY,
  frameIndex,
  fullW,
  fullH
) {
  const diameterFull = blob.diameter / fullToCanvasX;
  if (diameterFull > Math.min(fullW, fullH) * MAX_REASONABLE_DIAMETER_RATIO) {
    return false;
  }
  if (!prevDetection || prevDetection.confidence < 0.2) return true;

  const pred = predictedDetection(prevDetection, frameIndex);
  const predX = pred.x * fullToCanvasX;
  const predY = pred.y * fullToCanvasY;
  const dist = Math.sqrt(
    Math.pow(blob.cx - predX, 2) +
    Math.pow(blob.cy - predY, 2)
  ) / fullToCanvasX;
  const maxJump = Math.min(
    Math.max(fullW, fullH) * MAX_TRACK_JUMP_FRAME_RATIO,
    Math.max(
      MIN_TRACK_JUMP_PX,
      prevDetection.pixelDiameter * MAX_TRACK_JUMP_DIAMETERS * Math.sqrt(pred.dt)
    )
  );
  if (dist > maxJump) return false;

  const sizeRatio = diameterFull / Math.max(1, prevDetection.pixelDiameter);
  return sizeRatio >= MIN_TRACK_SIZE_RATIO && sizeRatio <= MAX_TRACK_SIZE_RATIO;
}

function updateTrack(ballId, result, frameIndex) {
  const prev = lastDetections[ballId] || null;
  const prevFrame =
    prev && Number.isFinite(prev.frameIndex) ? prev.frameIndex : frameIndex - 1;
  const dt = Math.max(1, frameIndex - prevFrame);
  const rawVx = prev ? (result.x - prev.x) / dt : 0;
  const rawVy = prev ? (result.y - prev.y) / dt : 0;
  result.vx = prev ? 0.65 * (prev.vx || 0) + 0.35 * rawVx : rawVx;
  result.vy = prev ? 0.65 * (prev.vy || 0) + 0.35 * rawVy : rawVy;
  result.frameIndex = frameIndex;
  result.misses = 0;
  lastDetections[ballId] = result;
  return result;
}

function markTrackMiss(ballId) {
  const prev = lastDetections[ballId] || null;
  if (!prev) return;
  prev.misses = (prev.misses || 0) + 1;
  if (prev.misses > MAX_LOST_FRAMES) {
    delete lastDetections[ballId];
  } else {
    lastDetections[ballId] = prev;
  }
}

function resultPassesTrackGate(result, prevDetection, frameIndex, fullW, fullH) {
  if (result.pixelDiameter > Math.min(fullW, fullH) * MAX_REASONABLE_DIAMETER_RATIO) {
    return false;
  }
  if (!prevDetection || prevDetection.confidence < 0.2) return true;

  const pred = predictedDetection(prevDetection, frameIndex);
  const dist = Math.sqrt(
    Math.pow(result.x - pred.x, 2) +
    Math.pow(result.y - pred.y, 2)
  );
  const maxJump = Math.min(
    Math.max(fullW, fullH) * MAX_TRACK_JUMP_FRAME_RATIO,
    Math.max(
      MIN_TRACK_JUMP_PX,
      prevDetection.pixelDiameter * MAX_TRACK_JUMP_DIAMETERS * Math.sqrt(pred.dt)
    )
  );
  if (dist > maxJump) return false;

  const sizeRatio = result.pixelDiameter / Math.max(1, prevDetection.pixelDiameter);
  return sizeRatio >= MIN_TRACK_SIZE_RATIO && sizeRatio <= MAX_TRACK_SIZE_RATIO;
}

function selectBestBlob(blobs, prevDetection, fullToCanvasX, fullToCanvasY, frameIndex, fullW, fullH) {
  if (blobs.length === 0) return null;

  // Score each blob
  let bestScore = -Infinity;
  let bestBlob = null;

  for (const blob of blobs) {
    if (
      !blobPassesTrackGate(
        blob,
        prevDetection,
        fullToCanvasX,
        fullToCanvasY,
        frameIndex,
        fullW,
        fullH
      )
    ) {
      continue;
    }

    let score = 0;

    // Prefer circular blobs (ball-shaped)
    score += blob.circularity * 30;
    score += blob.aspectRatio * 20;

    // Prefer larger blobs (more confident detection)
    score += Math.min(blob.area / 50, 20);

    // Penalize very elongated shapes
    if (blob.aspectRatio < 0.4) score -= 30;

    // Motion prediction: prefer blobs near previous detection
    if (prevDetection) {
      const pred = predictedDetection(prevDetection, frameIndex);
      const predX = pred.x * fullToCanvasX;
      const predY = pred.y * fullToCanvasY;
      const dist = Math.sqrt(
        Math.pow(blob.cx - predX, 2) +
        Math.pow(blob.cy - predY, 2)
      );
      // Strong bonus for being close to predicted position
      score += Math.max(0, 50 - dist * 0.5);
    }

    if (score > bestScore) {
      bestScore = score;
      bestBlob = blob;
    }
  }

  return bestBlob;
}

// ---- MULTI-SCALE DETECTION ----

function detectAtScale(canvas, ctx, profile, prevDetection, fullW, fullH, frameIndex) {
  const w = canvas.width;
  const h = canvas.height;
  const fullToCanvasX = w / fullW;
  const fullToCanvasY = h / fullH;

  const imageData = ctx.getImageData(0, 0, w, h);

  // Histogram backprojection
  const bp = backproject(imageData, profile);

  // Skip erode so small / distant balls (2-3 px in low-res) survive into
  // the blob pass. A single dilate still bridges 1-px gaps between
  // disconnected ball fragments. False-positive noise is rejected
  // downstream by selectBestBlob (circularity, area, motion bonus).
  const cleaned = dilate(bp.mask, bp.width, bp.height, 1);

  // Find blobs (minimum size scales with resolution)
  const minBlobSize = Math.max(2, Math.round(w / 160));
  const blobs = findBlobs(cleaned, bp.width, bp.height, minBlobSize);

  // Select best blob
  return selectBestBlob(
    blobs,
    prevDetection,
    fullToCanvasX,
    fullToCanvasY,
    frameIndex,
    fullW,
    fullH
  );
}

// ---- MAIN DETECTION PIPELINE ----

function detectBall(profile, ballId, fullW, fullH, frameIndex) {
  const prev = lastDetections[ballId] || null;

  // Scale 1: Low res (160px) — fast broad search
  lowCanvas.width = 160;
  lowCanvas.height = Math.round(fullH * (160 / fullW));
  lowCtx.drawImage(mainCanvas, 0, 0, lowCanvas.width, lowCanvas.height);
  const lowBlob = detectAtScale(lowCanvas, lowCtx, profile, prev, fullW, fullH, frameIndex);

  if (!lowBlob) {
    // Scale 2: Medium res (320px) — catches smaller balls
    medCanvas.width = 320;
    medCanvas.height = Math.round(fullH * (320 / fullW));
    medCtx.drawImage(mainCanvas, 0, 0, medCanvas.width, medCanvas.height);
    const medBlob = detectAtScale(medCanvas, medCtx, profile, prev, fullW, fullH, frameIndex);

    if (!medBlob) {
      markTrackMiss(ballId);
      return null;
    }

    // Refine at full res around medium detection
    return refineDetection(medBlob, 320 / fullW, fullW, fullH, profile, ballId, frameIndex, prev);
  }

  // Refine at full res around low-res detection
  return refineDetection(lowBlob, 160 / fullW, fullW, fullH, profile, ballId, frameIndex, prev);
}

function refineDetection(blob, scale, fullW, fullH, profile, ballId, frameIndex, prevDetection) {
  // Map to full-res coordinates
  const fullX = Math.round(blob.cx / scale);
  const fullY = Math.round(blob.cy / scale);
  const estDiam = Math.round(blob.diameter / scale);

  // Crop a region around the detection (3x estimated diameter, min 200px)
  const cropSize = Math.max(estDiam * 3, 200);
  const halfCrop = Math.round(cropSize / 2);

  const cropX = Math.max(0, fullX - halfCrop);
  const cropY = Math.max(0, fullY - halfCrop);
  const cropW = Math.min(cropSize, fullW - cropX);
  const cropH = Math.min(cropSize, fullH - cropY);

  cropCanvas.width = cropW;
  cropCanvas.height = cropH;
  cropCtx.drawImage(mainCanvas, cropX, cropY, cropW, cropH, 0, 0, cropW, cropH);

  const cropData = cropCtx.getImageData(0, 0, cropW, cropH);
  const bp = backproject(cropData, profile);

  // Same morphology-relaxation as detectAtScale — refine fails on tiny
  // ball crops if we erode first. Crop is already spatially-constrained,
  // so noise risk is low.
  const cleaned = dilate(bp.mask, bp.width, bp.height, 1);

  const blobs = findBlobs(cleaned, bp.width, bp.height, 3);

  if (blobs.length === 0) {
    // Fall back to low-res detection
    const result = {
      x: fullX,
      y: fullY,
      pixelDiameter: estDiam,
      confidence: 0.15
    };
    if (!resultPassesTrackGate(result, prevDetection, frameIndex, fullW, fullH)) {
      markTrackMiss(ballId);
      return null;
    }
    return updateTrack(ballId, result, frameIndex);
  }

  // Pick the most circular, largest blob
  blobs.sort((a, b) => {
    const scoreA = a.circularity * a.area * a.aspectRatio;
    const scoreB = b.circularity * b.area * b.aspectRatio;
    return scoreB - scoreA;
  });

  const best = blobs[0];
  const confidence = Math.min(
    best.circularity * best.aspectRatio * Math.min(best.area / 100, 1),
    1
  );

  const result = {
    x: cropX + best.cx,
    y: cropY + best.cy,
    pixelDiameter: refineBlobDiameterFromMask(cleaned, bp.width, bp.height, best),
    confidence: confidence
  };

  if (!resultPassesTrackGate(result, prevDetection, frameIndex, fullW, fullH)) {
    markTrackMiss(ballId);
    return null;
  }
  return updateTrack(ballId, result, frameIndex);
}

// ---- MESSAGE HANDLER ----

window.addEventListener('message', function(e) {
  try {
    const msg = JSON.parse(e.data);

    if (msg.type === 'loadImage') {
      const img = new Image();
      img.onload = function() {
        mainCanvas.width = img.width;
        mainCanvas.height = img.height;
        mainCtx.drawImage(img, 0, 0);
        window.ReactNativeWebView.postMessage(JSON.stringify({
          type: 'imageLoaded',
          width: img.width,
          height: img.height
        }));
      };
      img.onerror = function() {
        window.ReactNativeWebView.postMessage(JSON.stringify({
          type: 'error',
          message: 'Failed to load image'
        }));
      };
      img.src = 'data:image/jpeg;base64,' + msg.base64;
    }

    if (msg.type === 'sampleColor') {
      const imageData = mainCtx.getImageData(0, 0, mainCanvas.width, mainCanvas.height);
      const profile = buildProfile(imageData, msg.x, msg.y, msg.radius || 25, msg.sensitivity);
      window.ReactNativeWebView.postMessage(JSON.stringify({
        type: 'colorProfile',
        profile: profile
      }));
    }

    if (msg.type === 'detect') {
      const results = [];
      for (const ball of msg.balls) {
        const det = detectBall(ball.profile, ball.id, mainCanvas.width, mainCanvas.height, msg.frameIndex);
        results.push({
          ballId: ball.id,
          detection: det
        });
      }
      window.ReactNativeWebView.postMessage(JSON.stringify({
        type: 'detections',
        results: results,
        frameIndex: msg.frameIndex
      }));
    }

    if (msg.type === 'loadAndDetect') {
      const img = new Image();
      img.onload = function() {
        mainCanvas.width = img.width;
        mainCanvas.height = img.height;
        mainCtx.drawImage(img, 0, 0);
        const imageData = mainCtx.getImageData(0, 0, mainCanvas.width, mainCanvas.height);
        const results = [];
        const stripSignals = [];
        for (const ball of msg.balls) {
          const det = detectBall(ball.profile, ball.id, mainCanvas.width, mainCanvas.height, msg.frameIndex);
          if (det) {
            stripSignals.push({
              ballId: ball.id,
              samples: meanWaterStripBrightness(
                imageData,
                det.x,
                det.y,
                det.pixelDiameter
              )
            });
          }
          results.push({
            ballId: ball.id,
            detection: det
          });
        }
        window.ReactNativeWebView.postMessage(JSON.stringify({
          type: 'detections',
          results: results,
          stripSignals: stripSignals,
          frameIndex: msg.frameIndex
        }));
      };
      img.onerror = function() {
        window.ReactNativeWebView.postMessage(JSON.stringify({
          type: 'error',
          message: 'Failed to load image'
        }));
      };
      img.src = 'data:image/jpeg;base64,' + msg.base64;
    }

    if (msg.type === 'resetTracking') {
      lastDetections = {};
      window.ReactNativeWebView.postMessage(JSON.stringify({
        type: 'trackingReset'
      }));
    }

    if (msg.type === 'seedTracking') {
      lastDetections[msg.ballId] = {
        x: msg.x,
        y: msg.y,
        pixelDiameter: msg.pixelDiameter,
        confidence: 0.8,
        frameIndex: msg.frameIndex || 0,
        vx: 0,
        vy: 0,
        misses: 0
      };
      window.ReactNativeWebView.postMessage(JSON.stringify({
        type: 'trackingSeeded'
      }));
    }

  } catch(err) {
    window.ReactNativeWebView.postMessage(JSON.stringify({
      type: 'error',
      message: err.message
    }));
  }
});

window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'ready' }));

</script>
</body>
</html>
`;

// ---- REACT NATIVE INTERFACE ----

type PendingCallback = {
  resolve: (data: any) => void;
  reject: (err: Error) => void;
  type: string;
};

let pendingCallbacks: PendingCallback[] = [];

export function handleVisionMessage(event: any) {
  try {
    const msg = JSON.parse(event.nativeEvent.data);

    // An error from the WebView should reject whatever call is in flight,
    // not wait for a phantom "error"-typed pending callback.
    if (msg.type === "error" && pendingCallbacks.length > 0) {
      const cb = pendingCallbacks.shift()!;
      cb.reject(new Error(msg.message || "Vision engine error"));
      return;
    }

    const idx = pendingCallbacks.findIndex((cb) => cb.type === msg.type);
    if (idx >= 0) {
      const cb = pendingCallbacks[idx];
      pendingCallbacks.splice(idx, 1);
      cb.resolve(msg);
    }
  } catch {}
}

function sendAndWait(
  webview: RefObject<WebView | null>,
  message: any,
  responseType: string,
  timeoutMs: number = 30000
): Promise<any> {
  return new Promise((resolve, reject) => {
    const cb: PendingCallback = { resolve, reject, type: responseType };
    pendingCallbacks.push(cb);

    webview.current?.postMessage(JSON.stringify(message));

    setTimeout(() => {
      const idx = pendingCallbacks.indexOf(cb);
      if (idx >= 0) {
        pendingCallbacks.splice(idx, 1);
        reject(new Error("Vision engine timeout (" + responseType + ")"));
      }
    }, timeoutMs);
  });
}

export function waitForReady(webview: RefObject<WebView | null>): Promise<void> {
  return new Promise((resolve) => {
    const cb: PendingCallback = {
      resolve: () => resolve(),
      reject: () => resolve(),
      type: "ready",
    };
    pendingCallbacks.push(cb);

    setTimeout(() => {
      const idx = pendingCallbacks.indexOf(cb);
      if (idx >= 0) {
        pendingCallbacks.splice(idx, 1);
        resolve();
      }
    }, 5000);
  });
}

// Convert local URI to base64. One native call via expo-file-system —
// avoids a fetch+Blob+FileReader round-trip per frame in the hot loop.
async function uriToBase64(uri: string): Promise<string> {
  return FileSystem.readAsStringAsync(uri, {
    encoding: FileSystem.EncodingType.Base64,
  });
}

// ---- PUBLIC API ----

export async function loadImage(
  webview: RefObject<WebView | null>,
  uri: string
): Promise<{ width: number; height: number }> {
  const base64 = await uriToBase64(uri);
  const result = await sendAndWait(
    webview,
    { type: "loadImage", base64 },
    "imageLoaded",
    20000
  );
  return { width: result.width, height: result.height };
}

export async function sampleColor(
  webview: RefObject<WebView | null>,
  x: number,
  y: number,
  radius: number = 25,
  sensitivity: 'low' | 'med' | 'high' = 'med'
): Promise<ColorProfile | null> {
  const result = await sendAndWait(
    webview,
    { type: "sampleColor", x, y, radius, sensitivity },
    "colorProfile"
  );
  return result.profile;
}

export async function detectBalls(
  webview: RefObject<WebView | null>,
  frameUri: string,
  balls: { id: number; profile: ColorProfile }[],
  frameIndex: number
): Promise<{
  results: { ballId: number; detection: Detection | null }[];
  stripSignals: {
    ballId: number;
    samples: {
      angleDeg: number;
      brightness: number;
      contrast: number;
      pixels: number;
      usableFraction: number;
    }[];
  }[];
}> {
  const base64 = await uriToBase64(frameUri);

  // One bridge round-trip per frame: load + detect in a single message.
  const result = await sendAndWait(
    webview,
    { type: "loadAndDetect", base64, balls, frameIndex },
    "detections",
    30000
  );

  return {
    results: result.results,
    stripSignals: result.stripSignals ?? [],
  };
}

export async function resetTracking(
  webview: RefObject<WebView | null>
): Promise<void> {
  await sendAndWait(
    webview,
    { type: "resetTracking" },
    "trackingReset"
  );
}

export async function seedTracking(
  webview: RefObject<WebView | null>,
  ballId: number,
  x: number,
  y: number,
  pixelDiameter: number,
  frameIndex: number = 0
): Promise<void> {
  await sendAndWait(
    webview,
    { type: "seedTracking", ballId, x, y, pixelDiameter, frameIndex },
    "trackingSeeded"
  );
}
