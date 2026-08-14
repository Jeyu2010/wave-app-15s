import { RefObject } from "react";
import { WebView } from "react-native-webview";
import * as FileSystem from "expo-file-system/legacy";
import { ColorProfile, Detection } from "./ballDetector";
import { withTimeout } from "./asyncTimeout";
import { VisionRequestBroker } from "./visionRequestBroker";
import {
  ANALYSIS_FRAME_RATE,
  MEASUREMENT_SEGMENT_SEC,
  samplesForDuration,
  TRACK_LOST_TOLERANCE_SEC,
} from "../constants/measurement";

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
let adaptiveProfiles = {};
let waterRegions = {};
let waterRegistration = {};
let staticWaterModels = {};

const MAX_LOST_FRAMES = ${samplesForDuration(
  TRACK_LOST_TOLERANCE_SEC,
  ANALYSIS_FRAME_RATE
)};
const MAX_REASONABLE_DIAMETER_RATIO = 0.35;
const MIN_TRACK_SIZE_RATIO = 0.35;
const MAX_TRACK_SIZE_RATIO = 2.8;
const MIN_TRACK_JUMP_PX = 50;
const MAX_TRACK_JUMP_FRAME_RATIO = 0.28;
const MAX_TRACK_JUMP_DIAMETERS = 10;
const MAX_PREDICTION_GAP_SEC = 0.75;
const WATER_STRIP_ANGLE_MIN_DEG = -3;
const WATER_STRIP_ANGLE_MAX_DEG = 3;
const WATER_STRIP_LENGTH_RATIO = 0.25;
const WATER_STRIP_THICKNESS_RATIO = 0.012;
const WATER_STRIP_MIN_LENGTH_PX = 120;
const WATER_STRIP_MAX_LENGTH_PX = 260;
const WATER_STRIP_MIN_THICKNESS_PX = 10;
const WATER_STRIP_BALL_EXCLUDE_RADIUS_PX = 20;
// Keep partially clean strips for diagnostics and relaxed analysis. The
// downstream strict selector still requires 80% clean-water coverage before a
// run can be labelled complete.
const WATER_STRIP_MIN_USABLE_FRACTION = 0.45;
const WATER_STRIP_WHITE_LUMINANCE = 235;
const WATER_STRIP_WHITE_CHROMA = 28;
const WATER_STRIP_COLOR_DISTANCE = 0.16;
const WATER_STRIP_ANALYSIS_END_SEC = ${MEASUREMENT_SEGMENT_SEC};
const WATER_REGISTRATION_LONG_EDGE = 160;
const WATER_REGISTRATION_MAX_SHIFT = 8;
const WATER_REGISTRATION_MIN_CONFIDENCE = 0.3;
const STATIC_WATER_MIN_FRAMES = 20;
const STATIC_WATER_MAX_STD = 2.5;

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

function collectColorStats(imageData, cx, cy, minRadius, maxRadius) {
  const w = imageData.width;
  const h = imageData.height;
  const d = imageData.data;
  const hueHist = new Array(36).fill(0);
  let satMin = 100, satMax = 0, valMin = 100, valMax = 0;
  const chromaSum = [0, 0, 0];
  const chromaSqSum = [0, 0, 0];
  let hueVectorX = 0, hueVectorY = 0, hueWeight = 0;
  let count = 0;
  const innerRadius = Math.max(0, minRadius);
  const outerRadius = Math.max(innerRadius, maxRadius);
  const minR2 = innerRadius * innerRadius;
  const maxR2 = outerRadius * outerRadius;
  const scanRadius = Math.ceil(outerRadius);
  const centerX = Math.round(cx);
  const centerY = Math.round(cy);

  // Canvas ImageData can only be indexed at integer pixel coordinates. Circle
  // centers and radii come from gestures and are normally fractional. Starting
  // these loops at a fractional radius made every typed-array lookup undefined,
  // leaving the hue histogram empty and incorrectly defaulting its peak to red.
  for (let dy = -scanRadius; dy <= scanRadius; dy++) {
    for (let dx = -scanRadius; dx <= scanRadius; dx++) {
      const distanceSq = dx*dx + dy*dy;
      if (distanceSq < minR2 || distanceSq > maxR2) continue;
      const px = centerX + dx, py = centerY + dy;
      if (px < 0 || py < 0 || px >= w || py >= h) continue;
      const i = (py * w + px) * 4;
      const hsv = rgbToHsv(d[i], d[i+1], d[i+2]);
      if (hsv.v < 4) continue;
      const total = Math.max(1, d[i] + d[i+1] + d[i+2]);
      const chromatic = [d[i] / total, d[i+1] / total, d[i+2] / total];
      for (let channel = 0; channel < 3; channel++) {
        chromaSum[channel] += chromatic[channel];
        chromaSqSum[channel] += chromatic[channel] * chromatic[channel];
      }
      if (hsv.s >= 4) {
        const bin = Math.min(35, Math.floor(hsv.h / 10));
        const weight = Math.max(0.1, hsv.s / 100);
        const hueRadians = hsv.h * Math.PI / 180;
        hueHist[bin] += weight;
        hueVectorX += Math.cos(hueRadians) * weight;
        hueVectorY += Math.sin(hueRadians) * weight;
        hueWeight += weight;
      }
      if (hsv.s < satMin) satMin = hsv.s;
      if (hsv.s > satMax) satMax = hsv.s;
      if (hsv.v < valMin) valMin = hsv.v;
      if (hsv.v > valMax) valMax = hsv.v;
      count++;
    }
  }

  if (count === 0) return null;

  const hueTotal = hueHist.reduce(function(sum, value) { return sum + value; }, 0);
  if (hueTotal > 0) {
    for (let i = 0; i < 36; i++) hueHist[i] /= hueTotal;
  }
  const mean = chromaSum.map(function(value) { return value / count; });
  const std = chromaSqSum.map(function(value, channel) {
    return Math.sqrt(Math.max(0.000025, value / count - mean[channel] * mean[channel]));
  });

  return {
    hueHist: hueHist,
    satMin: satMin,
    satMax: satMax,
    valMin: valMin,
    valMax: valMax,
    chromaticMean: mean,
    chromaticStd: std,
    averageHue: hueWeight > 0
      ? (Math.atan2(hueVectorY, hueVectorX) * 180 / Math.PI + 360) % 360
      : null,
    count: count
  };
}

function buildProfile(imageData, cx, cy, radius, sensitivity, averageWholeCircle) {
  const safeRadius = Math.max(3, radius);
  const foreground = collectColorStats(imageData, cx, cy, 0, safeRadius * 0.92);
  // Keep the tracking profile's existing inset sample so edge water does not
  // weaken detection. Registration separately samples the complete fitted
  // circle only to determine the color name shown to the user.
  const colorAverage = averageWholeCircle
    ? collectColorStats(imageData, cx, cy, 0, safeRadius)
    : foreground;
  const background = collectColorStats(
    imageData,
    cx,
    cy,
    safeRadius * 1.18,
    safeRadius * 1.75
  );
  if (!foreground) return null;

  // Find peak hue bin
  let peakBin = 0, peakVal = 0;
  for (let i = 0; i < 36; i++) {
    if (foreground.hueHist[i] > peakVal) {
      peakVal = foreground.hueHist[i];
      peakBin = i;
    }
  }

  const sp = SENSITIVITY_PARAMS[sensitivity] || SENSITIVITY_PARAMS.med;

  return {
    hueHist: foreground.hueHist,
    satRange: [
      Math.max(foreground.satMin - sp.satExpand, 0),
      Math.min(foreground.satMax + sp.satExpand, 100)
    ],
    valRange: [
      Math.max(foreground.valMin - sp.valExpand, 3),
      Math.min(foreground.valMax + sp.valExpand, 100)
    ],
    huePeak: peakBin * 10 + 5,
    averageHue: colorAverage && colorAverage.averageHue !== null
      ? Math.round(colorAverage.averageHue)
      : peakBin * 10 + 5,
    sensitivity: sensitivity || 'med',
    foregroundChromaticMean: foreground.chromaticMean,
    foregroundChromaticStd: foreground.chromaticStd,
    backgroundChromaticMean: background ? background.chromaticMean : null,
    backgroundChromaticStd: background ? background.chromaticStd : null,
    backgroundHueHist: background ? background.hueHist : null,
    sampleRadiusPx: safeRadius
  };
}

// ---- HISTOGRAM BACKPROJECTION ----
// Score each pixel by how well its hue matches the target histogram

function backproject(imageData, profile) {
  const w = imageData.width;
  const h = imageData.height;
  const d = imageData.data;
  const mask = new Uint8Array(w * h);
  const scores = new Float32Array(w * h);
  const sp = getSensParams(profile);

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

      const inRange =
        hsv.s >= profile.satRange[0] &&
        hsv.s <= profile.satRange[1] &&
        hsv.v >= profile.valRange[0] &&
        hsv.v <= profile.valRange[1];
      let foregroundLikelihood = 1;
      let separation = 0.5;
      if (profile.foregroundChromaticMean) {
        const total = Math.max(1, d[i] + d[i+1] + d[i+2]);
        const chromatic = [d[i] / total, d[i+1] / total, d[i+2] / total];
        let foregroundDistanceSq = 0;
        let backgroundDistanceSq = 0;
        for (let channel = 0; channel < 3; channel++) {
          const foregroundScale = Math.max(
            0.025,
            (profile.foregroundChromaticStd[channel] || 0.025) * 2.5
          );
          const foregroundDelta =
            (chromatic[channel] - profile.foregroundChromaticMean[channel]) /
            foregroundScale;
          foregroundDistanceSq += foregroundDelta * foregroundDelta;
          if (profile.backgroundChromaticMean) {
            const backgroundScale = Math.max(
              0.025,
              (profile.backgroundChromaticStd[channel] || 0.025) * 2.5
            );
            const backgroundDelta =
              (chromatic[channel] - profile.backgroundChromaticMean[channel]) /
              backgroundScale;
            backgroundDistanceSq += backgroundDelta * backgroundDelta;
          }
        }
        foregroundLikelihood = Math.exp(-0.5 * foregroundDistanceSq);
        if (profile.backgroundChromaticMean) {
          const foregroundDistance = Math.sqrt(foregroundDistanceSq);
          const backgroundDistance = Math.sqrt(backgroundDistanceSq);
          separation = backgroundDistance /
            Math.max(0.001, foregroundDistance + backgroundDistance);
        }
      }
      const rangeWeight = inRange ? 1 : 0.35;
      const combinedScore =
        score *
        rangeWeight *
        (0.35 + 0.65 * foregroundLikelihood) *
        (0.4 + 0.6 * separation);
      scores[y * w + x] = combinedScore;
      if (combinedScore > sp.scoreThresh) mask[y * w + x] = 1;
    }
  }

  return { mask, scores, width: w, height: h };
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

function findBlobs(connectivityMask, w, h, minSize, measurementMask, scoreMap) {
  const visited = new Uint8Array(w * h);
  const blobs = [];
  const rawMask = measurementMask || connectivityMask;

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!connectivityMask[y * w + x] || visited[y * w + x]) continue;

      // BFS flood fill
      const queue = [[x, y]];
      visited[y * w + x] = 1;
      const componentPixels = [];
      let queueIndex = 0;

      while (queueIndex < queue.length) {
        const [cx, cy] = queue[queueIndex++];
        componentPixels.push(cy * w + cx);

        const neighbors = [[cx-1,cy],[cx+1,cy],[cx,cy-1],[cx,cy+1]];
        for (const [nx, ny] of neighbors) {
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          if (visited[ny * w + nx] || !connectivityMask[ny * w + nx]) continue;
          visited[ny * w + nx] = 1;
          queue.push([nx, ny]);
        }
      }

      let sumX = 0, sumY = 0, count = 0, perimeter = 0, colorScore = 0;
      let minX = w, maxX = 0, minY = h, maxY = 0;
      for (let pixelIndex = 0; pixelIndex < componentPixels.length; pixelIndex++) {
        const index = componentPixels[pixelIndex];
        if (!rawMask[index]) continue;
        const px = index % w;
        const py = Math.floor(index / w);
        sumX += px;
        sumY += py;
        count++;
        colorScore += scoreMap ? scoreMap[index] : 1;
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
        if (px === 0 || !rawMask[index - 1]) perimeter++;
        if (px === w - 1 || !rawMask[index + 1]) perimeter++;
        if (py === 0 || !rawMask[index - w]) perimeter++;
        if (py === h - 1 || !rawMask[index + w]) perimeter++;
      }

      if (count >= minSize && perimeter > 0) {
        const bw = maxX - minX + 1;
        const bh = maxY - minY + 1;
        const circularity = Math.max(
          0,
          Math.min(1, (4 * Math.PI * count) / (perimeter * perimeter))
        );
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
          perimeter: perimeter,
          circularity: circularity,
          aspectRatio: aspectRatio,
          diameter: 2 * Math.sqrt(count / Math.PI),
          meanColorScore: colorScore / count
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

function refineBlobCircleFromMask(mask, w, h, blob) {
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

  let fittedCenterX = cx;
  let fittedCenterY = cy;
  let circleRadius = areaDiameter / 2;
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
      const fittedRadius = radiusSq > 0 ? Math.sqrt(radiusSq) : 0;
      const centerShift = Math.hypot(centerU, centerV);
      if (
        fittedRadius > areaDiameter * 0.25 &&
        fittedRadius < areaDiameter * 0.9 &&
        centerShift < areaDiameter * 0.45
      ) {
        fittedCenterX = cx + centerU;
        fittedCenterY = cy + centerV;
        circleRadius = fittedRadius;
      }
    }
  }

  const boxDiameter = (blob.width + blob.height) / 2;
  const lo = areaDiameter * 0.7;
  const hi = areaDiameter * 1.35;
  const clampedCircle = Math.max(lo, Math.min(hi, circleRadius * 2));
  const diameter = 0.45 * areaDiameter + 0.4 * clampedCircle + 0.15 * boxDiameter;
  const finalRadius = Math.max(0.5, diameter / 2);
  let residualSq = 0;
  let residualCount = 0;
  const angleBins = new Uint8Array(36);
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      if (!mask[y * w + x]) continue;
      const edge =
        x === 0 || y === 0 || x === w - 1 || y === h - 1 ||
        !mask[y * w + x - 1] || !mask[y * w + x + 1] ||
        !mask[(y - 1) * w + x] || !mask[(y + 1) * w + x];
      if (!edge) continue;
      const dx = x + 0.5 - fittedCenterX;
      const dy = y + 0.5 - fittedCenterY;
      const residual = Math.hypot(dx, dy) - finalRadius;
      residualSq += residual * residual;
      residualCount++;
      const angle = Math.atan2(dy, dx);
      const bin = Math.max(
        0,
        Math.min(35, Math.floor(((angle + Math.PI) / (2 * Math.PI)) * 36))
      );
      angleBins[bin] = 1;
    }
  }
  const residualPx = residualCount > 0
    ? Math.sqrt(residualSq / residualCount)
    : finalRadius;
  const edgeCoverage = angleBins.reduce(function(sum, value) {
    return sum + value;
  }, 0) / angleBins.length;
  const radiusUncertaintyPx = Math.max(
    0.25,
    residualPx / Math.sqrt(Math.max(1, residualCount / 8))
  );

  return {
    x: fittedCenterX,
    y: fittedCenterY,
    diameter: Math.max(1, diameter),
    residualPx: residualPx,
    edgeCoverage: edgeCoverage,
    radiusUncertaintyPx: radiusUncertaintyPx,
    localizationUncertaintyPx: Math.max(0.2, radiusUncertaintyPx / Math.sqrt(2))
  };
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

function registrationSignature(imageData) {
  const w = imageData.width;
  const h = imageData.height;
  const d = imageData.data;
  const scale = Math.max(w, h) / WATER_REGISTRATION_LONG_EDGE;
  const sw = Math.max(24, Math.round(w / scale));
  const sh = Math.max(24, Math.round(h / scale));
  const gray = new Float32Array(sw * sh);
  const feature = new Float32Array(sw * sh);
  for (let y = 0; y < sh; y++) {
    const sourceY = Math.min(h - 1, Math.round((y + 0.5) * h / sh));
    for (let x = 0; x < sw; x++) {
      const sourceX = Math.min(w - 1, Math.round((x + 0.5) * w / sw));
      const index = (sourceY * w + sourceX) * 4;
      gray[y * sw + x] =
        0.2126 * d[index] + 0.7152 * d[index + 1] + 0.0722 * d[index + 2];
    }
  }
  for (let y = 1; y < sh - 1; y++) {
    for (let x = 1; x < sw - 1; x++) {
      const index = y * sw + x;
      const neighborMean =
        (gray[index - 1] + gray[index + 1] +
          gray[index - sw] + gray[index + sw]) / 4;
      feature[index] = gray[index] - neighborMean;
    }
  }
  return {
    width: sw,
    height: sh,
    scaleX: w / sw,
    scaleY: h / sh,
    feature: feature
  };
}

function registrationScore(
  reference,
  current,
  shiftX,
  shiftY,
  exclusions,
  sampleStep
) {
  const w = reference.width;
  const h = reference.height;
  const step = sampleStep || 3;
  let error = 0;
  let count = 0;
  for (let y = 3; y < h - 3; y += step) {
    const currentY = y + shiftY;
    if (currentY < 2 || currentY >= h - 2) continue;
    for (let x = 3; x < w - 3; x += step) {
      const currentX = x + shiftX;
      if (currentX < 2 || currentX >= w - 2) continue;
      let excluded = false;
      for (let k = 0; k < exclusions.length; k++) {
        const area = exclusions[k];
        const testX = area.current ? currentX : x;
        const testY = area.current ? currentY : y;
        const dx = testX - area.x;
        const dy = testY - area.y;
        if (dx * dx + dy * dy <= area.radius * area.radius) {
          excluded = true;
          break;
        }
      }
      if (excluded) continue;
      const refValue = reference.feature[y * w + x];
      const currentValue = current.feature[currentY * w + currentX];
      const texture = Math.abs(refValue) + Math.abs(currentValue);
      if (texture < 5) continue;
      error += Math.abs(refValue - currentValue) / (texture + 8);
      count++;
    }
  }
  return count >= (step >= 6 ? 30 : 80) ? error / count : Infinity;
}

function estimateWaterRegistration(
  imageData,
  ballId,
  ballX,
  ballY,
  ballDiameter,
  frameIndex
) {
  const current = registrationSignature(imageData);
  const state = waterRegistration[ballId];
  const currentBall = {
    x: ballX / current.scaleX,
    y: ballY / current.scaleY,
    radius: Math.max(3, ballDiameter * 1.8 / current.scaleX),
    current: true
  };
  if (!state ||
      state.reference.width !== current.width ||
      state.reference.height !== current.height) {
    waterRegistration[ballId] = {
      reference: current,
      ballX: currentBall.x,
      ballY: currentBall.y,
      ballRadius: currentBall.radius,
      lastFrameIndex: frameIndex,
      lastResult: { x: 0, y: 0, confidence: 1 }
    };
    return { x: 0, y: 0, confidence: 1 };
  }

  if (
    Number.isFinite(frameIndex) &&
    Number.isFinite(state.lastFrameIndex) &&
    frameIndex > state.lastFrameIndex &&
    frameIndex - state.lastFrameIndex < 2 &&
    state.lastResult
  ) {
    return state.lastResult;
  }

  const reference = state.reference;
  const exclusions = [
    {
      x: state.ballX,
      y: state.ballY,
      radius: state.ballRadius,
      current: false
    },
    currentBall
  ];
  let bestX = 0;
  let bestY = 0;
  let bestScore = Infinity;
  const maxShift = WATER_REGISTRATION_MAX_SHIFT;
  for (let shiftY = -maxShift; shiftY <= maxShift; shiftY++) {
    for (let shiftX = -maxShift; shiftX <= maxShift; shiftX++) {
      const score = registrationScore(
        reference,
        current,
        shiftX,
        shiftY,
        exclusions,
        6
      );
      if (score < bestScore) {
        bestScore = score;
        bestX = shiftX;
        bestY = shiftY;
      }
    }
  }
  const coarseX = bestX;
  const coarseY = bestY;
  for (let shiftY = coarseY - 1; shiftY <= coarseY + 1; shiftY++) {
    if (shiftY < -maxShift || shiftY > maxShift) continue;
    for (let shiftX = coarseX - 1; shiftX <= coarseX + 1; shiftX++) {
      if (shiftX < -maxShift || shiftX > maxShift) continue;
      const score = registrationScore(
        reference,
        current,
        shiftX,
        shiftY,
        exclusions
      );
      if (score < bestScore) {
        bestScore = score;
        bestX = shiftX;
        bestY = shiftY;
      }
    }
  }

  const zeroScore = registrationScore(
    reference,
    current,
    0,
    0,
    exclusions
  );
  const matchQuality = Number.isFinite(bestScore)
    ? clampValue(1 - bestScore / 0.65, 0, 1)
    : 0;
  const improvement = Number.isFinite(zeroScore) && zeroScore > 0
    ? clampValue((zeroScore - bestScore) / zeroScore, 0, 1)
    : 0;
  const confidence = clampValue(0.75 * matchQuality + 0.25 * improvement, 0, 1);
  if (confidence < WATER_REGISTRATION_MIN_CONFIDENCE) {
    state.lastFrameIndex = frameIndex;
    state.lastResult = { x: 0, y: 0, confidence: confidence };
    return state.lastResult;
  }
  state.lastFrameIndex = frameIndex;
  state.lastResult = {
    x: bestX * current.scaleX,
    y: bestY * current.scaleY,
    confidence: confidence
  };
  return state.lastResult;
}

function pixelLuminance(imageData, x, y) {
  const ix = Math.round(x);
  const iy = Math.round(y);
  if (ix < 0 || iy < 0 || ix >= imageData.width || iy >= imageData.height) {
    return null;
  }
  const index = (iy * imageData.width + ix) * 4;
  const d = imageData.data;
  return 0.2126 * d[index] + 0.7152 * d[index + 1] + 0.0722 * d[index + 2];
}

function detectTetherLines(imageData, ballX, ballY, ballDiameter) {
  const minDimension = Math.min(imageData.width, imageData.height);
  const startRadius = Math.max(8, ballDiameter * 0.65);
  const endRadius = Math.min(
    minDimension * 0.32,
    startRadius + Math.max(140, ballDiameter * 9)
  );
  const flank = clampValue(ballDiameter * 0.14, 3, 8);
  const candidates = [];
  for (let angleDeg = 0; angleDeg < 360; angleDeg += 5) {
    const theta = angleDeg * Math.PI / 180;
    const ux = Math.cos(theta);
    const uy = Math.sin(theta);
    const vx = -uy;
    const vy = ux;
    let signedSum = 0;
    let absoluteSum = 0;
    let contrasted = 0;
    let count = 0;
    for (let radius = startRadius; radius <= endRadius; radius += 4) {
      const x = ballX + ux * radius;
      const y = ballY + uy * radius;
      const center = pixelLuminance(imageData, x, y);
      const sideA = pixelLuminance(
        imageData,
        x + vx * flank,
        y + vy * flank
      );
      const sideB = pixelLuminance(
        imageData,
        x - vx * flank,
        y - vy * flank
      );
      if (center === null || sideA === null || sideB === null) continue;
      const signed = (sideA + sideB) / 2 - center;
      signedSum += signed;
      absoluteSum += Math.abs(signed);
      if (Math.abs(signed) >= 6) contrasted++;
      count++;
    }
    if (count < 18 || absoluteSum <= 0) continue;
    const coherence = Math.abs(signedSum) / absoluteSum;
    const coverage = contrasted / count;
    const score = absoluteSum / count * coherence * coverage;
    if (coherence >= 0.55 && coverage >= 0.42 && score >= 3.5) {
      candidates.push({
        angle: theta,
        score: score,
        start: startRadius,
        end: endRadius,
        width: clampValue(ballDiameter * 0.12, 2.5, 8)
      });
    }
  }
  candidates.sort(function(a, b) { return b.score - a.score; });
  const selected = [];
  for (let i = 0; i < candidates.length && selected.length < 2; i++) {
    const candidate = candidates[i];
    const separated = selected.every(function(line) {
      const delta = Math.abs(candidate.angle - line.angle);
      const wrapped = Math.min(delta, 2 * Math.PI - delta);
      return wrapped > 20 * Math.PI / 180;
    });
    if (separated) selected.push(candidate);
  }
  return selected;
}

function pointNearTether(x, y, ballX, ballY, lines) {
  const dx = x - ballX;
  const dy = y - ballY;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const ux = Math.cos(line.angle);
    const uy = Math.sin(line.angle);
    const along = dx * ux + dy * uy;
    if (along < line.start || along > line.end) continue;
    const across = Math.abs(-dx * uy + dy * ux);
    if (across <= line.width) return true;
  }
  return false;
}

function updateStaticWaterModel(ballId, key, value, foreignColor, edge) {
  if (!staticWaterModels[ballId]) staticWaterModels[ballId] = {};
  const models = staticWaterModels[ballId];
  let state = models[key];
  if (!state) {
    state = { count: 0, mean: 0, m2: 0 };
    models[key] = state;
  }
  state.count++;
  const delta = value - state.mean;
  state.mean += delta / state.count;
  state.m2 += delta * (value - state.mean);
  const variance = state.count > 1 ? state.m2 / (state.count - 1) : Infinity;
  return state.count >= STATIC_WATER_MIN_FRAMES &&
    Math.sqrt(Math.max(0, variance)) <= STATIC_WATER_MAX_STD &&
    (foreignColor || edge >= 12);
}

function buildFixedWaterRegions(w, h, ballX, ballY, ballDiameter) {
  const length = clampValue(
    w * WATER_STRIP_LENGTH_RATIO,
    WATER_STRIP_MIN_LENGTH_PX,
    WATER_STRIP_MAX_LENGTH_PX
  );
  const verticalOffset = Math.max(ballDiameter * 2.2, h * 0.045);
  const horizontalOffset = Math.max(ballDiameter * 2.5, length * 0.55);
  const marginX = length / 2 + 2;
  const marginY = Math.max(WATER_STRIP_MIN_THICKNESS_PX, w * WATER_STRIP_THICKNESS_RATIO) + 2;
  const clampX = function(x) { return clampValue(x, marginX, w - marginX); };
  const clampY = function(y) { return clampValue(y, marginY, h - marginY); };
  return [
    { id: 'left', x: clampX(ballX - horizontalOffset), y: clampY(ballY) },
    { id: 'right', x: clampX(ballX + horizontalOffset), y: clampY(ballY) },
    { id: 'upper', x: clampX(ballX), y: clampY(ballY - verticalOffset) },
    { id: 'lower', x: clampX(ballX), y: clampY(ballY + verticalOffset) }
  ].filter(function(region, idx, all) {
    return all.findIndex(function(other) {
      return Math.abs(other.x - region.x) < 4 && Math.abs(other.y - region.y) < 4;
    }) === idx;
  });
}

function globalWaterModel(imageData, ballX, ballY, excludeRadius) {
  const w = imageData.width;
  const h = imageData.height;
  const d = imageData.data;
  const values = [];
  const red = [];
  const green = [];
  const blue = [];
  const step = Math.max(8, Math.round(Math.min(w, h) / 70));
  for (let y = step / 2; y < h; y += step) {
    for (let x = step / 2; x < w; x += step) {
      const dx = x - ballX;
      const dy = y - ballY;
      if (dx * dx + dy * dy <= excludeRadius * excludeRadius) continue;
      const index = (Math.floor(y) * w + Math.floor(x)) * 4;
      const r = d[index], g = d[index + 1], b = d[index + 2];
      const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const chroma = Math.max(r, g, b) - Math.min(r, g, b);
      if (luminance >= WATER_STRIP_WHITE_LUMINANCE && chroma <= WATER_STRIP_WHITE_CHROMA) {
        continue;
      }
      values.push(luminance);
      const total = Math.max(1, r + g + b);
      red.push(r / total);
      green.push(g / total);
      blue.push(b / total);
    }
  }
  return values.length > 20
    ? {
        brightness: medianValue(values),
        rn: medianValue(red),
        gn: medianValue(green),
        bn: medianValue(blue)
      }
    : { brightness: 100, rn: 1 / 3, gn: 1 / 3, bn: 1 / 3 };
}

function measureFixedWaterRegions(
  imageData,
  ballId,
  ballX,
  ballY,
  ballDiameter,
  frameIndex
) {
  const w = imageData.width;
  const h = imageData.height;
  const d = imageData.data;
  if (!waterRegions[ballId]) {
    waterRegions[ballId] = buildFixedWaterRegions(w, h, ballX, ballY, ballDiameter);
  }
  const regions = waterRegions[ballId];
  const registration = estimateWaterRegistration(
    imageData,
    ballId,
    ballX,
    ballY,
    ballDiameter,
    frameIndex
  );
  const tetherLines = detectTetherLines(
    imageData,
    ballX,
    ballY,
    ballDiameter
  );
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
  const globalModel = globalWaterModel(
    imageData,
    ballX,
    ballY,
    excludeRadius
  );
  const globalBrightness = globalModel.brightness;
  const out = [];

  for (let regionIndex = 0; regionIndex < regions.length; regionIndex++) {
    const region = regions[regionIndex];
    const registeredX = region.x + registration.x;
    const registeredY = region.y + registration.y;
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
      let attemptedPixels = 0;
      let tetherMaskedPixels = 0;

      for (let s = -length / 2; s <= length / 2; s += 2) {
        for (let n = -thickness / 2; n <= thickness / 2; n += 2) {
          attemptedPixels++;
          const x = Math.round(registeredX + ux * s + vx * n);
          const y = Math.round(registeredY + uy * s + vy * n);
          if (x < 0 || y < 0 || x >= w || y >= h) continue;
          const dx = x - ballX;
          const dy = y - ballY;
          if (dx * dx + dy * dy <= excludeRadius * excludeRadius) continue;
          if (pointNearTether(x, y, ballX, ballY, tetherLines)) {
            tetherMaskedPixels++;
            continue;
          }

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
            bn: b / total,
            s: s
          });
        }
      }

      if (pixels.length <= 20 || attemptedPixels <= 20) continue;

      const stripByS = {};
      pixels.forEach(function(pixel) {
        const key = String(pixel.s);
        if (!stripByS[key]) stripByS[key] = [];
        stripByS[key].push(pixel);
      });
      const stripColumns = Object.keys(stripByS)
        .map(function(key) {
          const column = stripByS[key];
          return {
            s: Number(key),
            lum: medianValue(column.map(function(pixel) { return pixel.lum; })),
            rn: medianValue(column.map(function(pixel) { return pixel.rn; })),
            gn: medianValue(column.map(function(pixel) { return pixel.gn; })),
            bn: medianValue(column.map(function(pixel) { return pixel.bn; }))
          };
        })
        .sort(function(a, b) { return a.s - b.s; });
      const staticColumns = {};
      if (registration.confidence >= WATER_REGISTRATION_MIN_CONFIDENCE) {
        for (let columnIndex = 0; columnIndex < stripColumns.length; columnIndex++) {
          const column = stripColumns[columnIndex];
          const previous = stripColumns[Math.max(0, columnIndex - 1)];
          const next = stripColumns[Math.min(stripColumns.length - 1, columnIndex + 1)];
          const edge = Math.max(
            Math.abs(column.lum - previous.lum),
            Math.abs(next.lum - column.lum)
          );
          const colorDistance = Math.sqrt(
            Math.pow(column.rn - globalModel.rn, 2) +
            Math.pow(column.gn - globalModel.gn, 2) +
            Math.pow(column.bn - globalModel.bn, 2)
          );
          const modelKey =
            region.id + ':' + angleDeg + ':' + Math.round(column.s);
          if (updateStaticWaterModel(
            ballId,
            modelKey,
            column.lum - globalBrightness,
            colorDistance > 0.1,
            edge
          )) {
            staticColumns[String(column.s)] = true;
          }
        }
      }

      let staticMaskedPixels = 0;
      const clean = pixels.filter(function(pixel) {
        const chroma = Math.max(pixel.r, pixel.g, pixel.b) -
          Math.min(pixel.r, pixel.g, pixel.b);
        const nearWhite =
          pixel.lum >= WATER_STRIP_WHITE_LUMINANCE &&
          chroma <= WATER_STRIP_WHITE_CHROMA;
        const colorDistance = Math.sqrt(
          Math.pow(pixel.rn - globalModel.rn, 2) +
          Math.pow(pixel.gn - globalModel.gn, 2) +
          Math.pow(pixel.bn - globalModel.bn, 2)
        );
        const staticContaminant =
          staticColumns[String(pixel.s)] === true ||
          colorDistance > WATER_STRIP_COLOR_DISTANCE;
        if (staticContaminant) staticMaskedPixels++;
        return !nearWhite && !staticContaminant;
      });
      const usableFraction = clean.length / attemptedPixels;
      if (
        clean.length <= 20 ||
        usableFraction < WATER_STRIP_MIN_USABLE_FRACTION
      ) {
        continue;
      }

      const luminances = clean.map(function(pixel) { return pixel.lum; });
      const rawBrightness = medianValue(luminances);
      let sumSq = 0;
      for (let i = 0; i < luminances.length; i++) {
        const delta = luminances[i] - rawBrightness;
        sumSq += delta * delta;
      }
      const luminanceByS = {};
      clean.forEach(function(pixel) {
        const key = String(pixel.s);
        if (!luminanceByS[key]) luminanceByS[key] = [];
        luminanceByS[key].push(pixel.lum);
      });
      const ordered = Object.keys(luminanceByS)
        .map(function(key) {
          return { s: Number(key), lum: medianValue(luminanceByS[key]) };
        })
        .sort(function(a, b) { return a.s - b.s; });
      let edgeSum = 0;
      let edgeCount = 0;
      for (let i = 1; i < ordered.length; i++) {
        const ds = ordered[i].s - ordered[i - 1].s;
        if (ds > 0 && ds <= 4) {
          edgeSum += Math.abs(ordered[i].lum - ordered[i - 1].lum);
          edgeCount++;
        }
      }
      const normalizedBrightness =
        (rawBrightness - globalBrightness) / Math.max(12, globalBrightness);
      const edgeEnergy =
        (edgeCount > 0 ? edgeSum / edgeCount : 0) /
        Math.max(20, globalBrightness);
      out.push({
        regionId: region.id,
        angleDeg: angleDeg,
        brightness: normalizedBrightness + 0.2 * edgeEnergy,
        rawBrightness: rawBrightness,
        globalBrightness: globalBrightness,
        edgeEnergy: edgeEnergy,
        contrast: Math.sqrt(sumSq / clean.length),
        pixels: clean.length,
        usableFraction: usableFraction,
        registrationX: registration.x,
        registrationY: registration.y,
        registrationConfidence: registration.confidence,
        tetherMaskedFraction: tetherMaskedPixels / attemptedPixels,
        staticMaskedFraction: staticMaskedPixels / attemptedPixels
      });
    }
  }

  return out;
}

// ---- BEST BLOB SELECTION ----

function predictedDetection(prevDetection, frameIndex, timeSec) {
  if (!prevDetection) return null;
  if (Number.isFinite(timeSec) && Number.isFinite(prevDetection.timeSec)) {
    const dtSec = timeSec - prevDetection.timeSec;
    if (!(dtSec > 0) || dtSec > MAX_PREDICTION_GAP_SEC) return null;
    return {
      x: prevDetection.x + (prevDetection.vx || 0) * dtSec,
      y: prevDetection.y + (prevDetection.vy || 0) * dtSec,
      dt: Math.max(1, dtSec * ${ANALYSIS_FRAME_RATE})
    };
  }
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
  timeSec,
  fullW,
  fullH
) {
  const diameterFull = blob.diameter / fullToCanvasX;
  if (diameterFull > Math.min(fullW, fullH) * MAX_REASONABLE_DIAMETER_RATIO) {
    return false;
  }
  if (!prevDetection || prevDetection.confidence < 0.2) return true;

  const pred = predictedDetection(prevDetection, frameIndex, timeSec);
  if (!pred) return true;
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

function updateTrack(ballId, result, frameIndex, timeSec) {
  const prev = lastDetections[ballId] || null;
  const prevFrame =
    prev && Number.isFinite(prev.frameIndex) ? prev.frameIndex : frameIndex - 1;
  const hasRealTime =
    prev && Number.isFinite(timeSec) && Number.isFinite(prev.timeSec);
  const dt = hasRealTime
    ? Math.max(0.001, timeSec - prev.timeSec)
    : Math.max(1, frameIndex - prevFrame);
  const rawVx = prev ? (result.x - prev.x) / dt : 0;
  const rawVy = prev ? (result.y - prev.y) / dt : 0;
  result.vx = prev ? 0.65 * (prev.vx || 0) + 0.35 * rawVx : rawVx;
  result.vy = prev ? 0.65 * (prev.vy || 0) + 0.35 * rawVy : rawVy;
  result.frameIndex = frameIndex;
  result.timeSec = Number.isFinite(timeSec) ? timeSec : null;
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

function resultPassesTrackGate(result, prevDetection, frameIndex, timeSec, fullW, fullH) {
  if (result.pixelDiameter > Math.min(fullW, fullH) * MAX_REASONABLE_DIAMETER_RATIO) {
    return false;
  }
  if (!prevDetection || prevDetection.confidence < 0.2) return true;

  const pred = predictedDetection(prevDetection, frameIndex, timeSec);
  if (!pred) return true;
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

function rankBlobs(blobs, prevDetection, fullToCanvasX, fullToCanvasY, frameIndex, timeSec, fullW, fullH) {
  const ranked = [];
  for (const blob of blobs) {
    if (
      !blobPassesTrackGate(
        blob,
        prevDetection,
        fullToCanvasX,
        fullToCanvasY,
        frameIndex,
        timeSec,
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
      const pred = predictedDetection(prevDetection, frameIndex, timeSec);
      if (pred) {
        const predX = pred.x * fullToCanvasX;
        const predY = pred.y * fullToCanvasY;
        const dist = Math.sqrt(
          Math.pow(blob.cx - predX, 2) +
          Math.pow(blob.cy - predY, 2)
        );
        score += Math.max(0, 50 - dist * 0.5);
      }
    }
    score += Math.min(20, blob.meanColorScore * 500);
    ranked.push({ blob: blob, score: score });
  }
  ranked.sort(function(a, b) { return b.score - a.score; });
  return ranked.slice(0, 4).map(function(item) { return item.blob; });
}

// ---- MULTI-SCALE DETECTION ----

function detectAtScale(canvas, ctx, profile, prevDetection, fullW, fullH, frameIndex, timeSec) {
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
  const blobs = findBlobs(
    cleaned,
    bp.width,
    bp.height,
    minBlobSize,
    bp.mask,
    bp.scores
  );

  // Select best blob
  return rankBlobs(
    blobs,
    prevDetection,
    fullToCanvasX,
    fullToCanvasY,
    frameIndex,
    timeSec,
    fullW,
    fullH
  );
}

// ---- MAIN DETECTION PIPELINE ----

function detectBall(profile, ballId, fullW, fullH, frameIndex, timeSec) {
  const prev = lastDetections[ballId] || null;
  const activeProfile = adaptiveProfiles[ballId] || profile;

  // Scale 1: Low res (160px) — fast broad search
  lowCanvas.width = 160;
  lowCanvas.height = Math.round(fullH * (160 / fullW));
  lowCtx.drawImage(mainCanvas, 0, 0, lowCanvas.width, lowCanvas.height);
  const lowBlobs = detectAtScale(
    lowCanvas, lowCtx, activeProfile, prev, fullW, fullH, frameIndex, timeSec
  );
  for (let idx = 0; idx < lowBlobs.length; idx++) {
    const result = refineDetection(
      lowBlobs[idx], 160 / fullW, fullW, fullH, activeProfile,
      ballId, frameIndex, timeSec, prev
    );
    if (result) return result;
  }

  // Medium pass is both a small-ball fallback and a second chance when the
  // highest-ranked coarse candidate failed full-resolution circle gates.
  medCanvas.width = 320;
  medCanvas.height = Math.round(fullH * (320 / fullW));
  medCtx.drawImage(mainCanvas, 0, 0, medCanvas.width, medCanvas.height);
  const medBlobs = detectAtScale(
    medCanvas, medCtx, activeProfile, prev, fullW, fullH, frameIndex, timeSec
  );
  for (let idx = 0; idx < medBlobs.length; idx++) {
    const result = refineDetection(
      medBlobs[idx], 320 / fullW, fullW, fullH, activeProfile,
      ballId, frameIndex, timeSec, prev
    );
    if (result) return result;
  }
  markTrackMiss(ballId);
  return null;
}

function refineDetection(blob, scale, fullW, fullH, profile, ballId, frameIndex, timeSec, prevDetection) {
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

  const blobs = findBlobs(cleaned, bp.width, bp.height, 3, bp.mask, bp.scores);

  if (blobs.length === 0) {
    return null;
  }

  // Pick the most circular, largest blob
  blobs.sort((a, b) => {
    const scoreA = a.circularity * a.area * a.aspectRatio;
    const scoreB = b.circularity * b.area * b.aspectRatio;
    return scoreB - scoreA;
  });

  const sp = getSensParams(profile);
  for (let idx = 0; idx < Math.min(5, blobs.length); idx++) {
    const candidate = blobs[idx];
    const circle = refineBlobCircleFromMask(
      bp.mask,
      bp.width,
      bp.height,
      candidate
    );
    const radius = circle.diameter / 2;
    const relativeResidual = circle.residualPx / Math.max(1, radius);
    if (
      candidate.aspectRatio < 0.25 ||
      candidate.circularity < 0.08 ||
      circle.edgeCoverage < 0.1 ||
      relativeResidual > 1
    ) {
      continue;
    }
    const residualScore = Math.max(0, 1 - relativeResidual / 0.5);
    const colorScore = Math.min(
      1,
      candidate.meanColorScore / Math.max(0.001, sp.scoreThresh * 4)
    );
    const sizeScore = Math.min(1, candidate.area / 80);
    const confidence = Math.max(
      0,
      Math.min(
        1,
        0.25 * candidate.circularity +
          0.15 * candidate.aspectRatio +
          0.2 * residualScore +
          0.15 * circle.edgeCoverage +
          0.15 * colorScore +
          0.1 * sizeScore
      )
    );
    const result = {
      x: cropX + circle.x,
      y: cropY + circle.y,
      pixelDiameter: circle.diameter,
      confidence: confidence,
      localizationUncertaintyPx: circle.localizationUncertaintyPx,
      radiusUncertaintyPx: circle.radiusUncertaintyPx,
      circularity: candidate.circularity,
      circleResidualPx: circle.residualPx
    };

    if (!resultPassesTrackGate(
      result, prevDetection, frameIndex, timeSec, fullW, fullH
    )) {
      continue;
    }
    return updateTrack(ballId, result, frameIndex, timeSec);
  }
  return null;
}

function blendArray(base, observed, rate) {
  if (!base || !observed || base.length !== observed.length) return base || observed;
  return base.map(function(value, idx) {
    return value * (1 - rate) + observed[idx] * rate;
  });
}

function adaptBallProfile(ballId, registeredProfile, imageData, detection) {
  if (
    !detection ||
    detection.confidence < 0.78 ||
    detection.radiusUncertaintyPx > detection.pixelDiameter * 0.12
  ) return;
  const current = adaptiveProfiles[ballId] || registeredProfile;
  const observed = buildProfile(
    imageData,
    detection.x,
    detection.y,
    Math.max(3, detection.pixelDiameter / 2),
    current.sensitivity || 'med'
  );
  if (!observed || !observed.foregroundChromaticMean) return;
  const rate = 0.03;
  adaptiveProfiles[ballId] = {
    ...current,
    hueHist: blendArray(current.hueHist, observed.hueHist, rate),
    satRange: [
      current.satRange[0] * (1 - rate) + observed.satRange[0] * rate,
      current.satRange[1] * (1 - rate) + observed.satRange[1] * rate
    ],
    valRange: [
      current.valRange[0] * (1 - rate) + observed.valRange[0] * rate,
      current.valRange[1] * (1 - rate) + observed.valRange[1] * rate
    ],
    foregroundChromaticMean: blendArray(
      current.foregroundChromaticMean,
      observed.foregroundChromaticMean,
      rate
    ),
    foregroundChromaticStd: blendArray(
      current.foregroundChromaticStd,
      observed.foregroundChromaticStd,
      rate
    ),
    backgroundChromaticMean: blendArray(
      current.backgroundChromaticMean,
      observed.backgroundChromaticMean,
      rate
    ),
    backgroundChromaticStd: blendArray(
      current.backgroundChromaticStd,
      observed.backgroundChromaticStd,
      rate
    ),
    backgroundHueHist: blendArray(
      current.backgroundHueHist,
      observed.backgroundHueHist,
      rate
    )
  };
}

// ---- MESSAGE HANDLER ----

window.addEventListener('message', function(e) {
  let activeRequestId = null;
  try {
    const msg = JSON.parse(e.data);
    activeRequestId = msg.requestId || null;

    if (msg.type === 'loadImage') {
      const img = new Image();
      img.onload = function() {
        mainCanvas.width = img.width;
        mainCanvas.height = img.height;
        mainCtx.drawImage(img, 0, 0);
        window.ReactNativeWebView.postMessage(JSON.stringify({
          type: 'imageLoaded',
          requestId: msg.requestId,
          width: img.width,
          height: img.height
        }));
      };
      img.onerror = function() {
        window.ReactNativeWebView.postMessage(JSON.stringify({
          type: 'error',
          requestId: msg.requestId,
          message: 'Failed to load image'
        }));
      };
      img.src = 'data:image/jpeg;base64,' + msg.base64;
    }

    if (msg.type === 'sampleColor') {
      const imageData = mainCtx.getImageData(0, 0, mainCanvas.width, mainCanvas.height);
      const profile = buildProfile(
        imageData,
        msg.x,
        msg.y,
        msg.radius || 25,
        msg.sensitivity,
        true
      );
      window.ReactNativeWebView.postMessage(JSON.stringify({
        type: 'colorProfile',
        requestId: msg.requestId,
        profile: profile
      }));
    }

    if (msg.type === 'detect') {
      const results = [];
      for (const ball of msg.balls) {
        const det = detectBall(
          ball.profile,
          ball.id,
          mainCanvas.width,
          mainCanvas.height,
          msg.frameIndex,
          msg.timeSec
        );
        results.push({
          ballId: ball.id,
          detection: det
        });
      }
      window.ReactNativeWebView.postMessage(JSON.stringify({
        type: 'detections',
        requestId: msg.requestId,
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
          const det = detectBall(
            ball.profile,
            ball.id,
            mainCanvas.width,
            mainCanvas.height,
            msg.frameIndex,
            msg.timeSec
          );
          adaptBallProfile(ball.id, ball.profile, imageData, det);
          if (
            det &&
            (!Number.isFinite(msg.timeSec) ||
              msg.timeSec < WATER_STRIP_ANALYSIS_END_SEC)
          ) {
            stripSignals.push({
              ballId: ball.id,
              samples: measureFixedWaterRegions(
                imageData,
                ball.id,
                det.x,
                det.y,
                det.pixelDiameter,
                msg.frameIndex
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
          requestId: msg.requestId,
          results: results,
          stripSignals: stripSignals,
          frameIndex: msg.frameIndex
        }));
      };
      img.onerror = function() {
        window.ReactNativeWebView.postMessage(JSON.stringify({
          type: 'error',
          requestId: msg.requestId,
          message: 'Failed to load image'
        }));
      };
      img.src = 'data:image/jpeg;base64,' + msg.base64;
    }

    if (msg.type === 'resetTracking') {
      lastDetections = {};
      adaptiveProfiles = {};
      waterRegions = {};
      waterRegistration = {};
      staticWaterModels = {};
      window.ReactNativeWebView.postMessage(JSON.stringify({
        type: 'trackingReset',
        requestId: msg.requestId
      }));
    }

    if (msg.type === 'seedTracking') {
      lastDetections[msg.ballId] = {
        x: msg.x,
        y: msg.y,
        pixelDiameter: msg.pixelDiameter,
        confidence: 0.8,
        frameIndex: msg.frameIndex || 0,
        timeSec: Number.isFinite(msg.timeSec) ? msg.timeSec : null,
        vx: 0,
        vy: 0,
        misses: 0
      };
      window.ReactNativeWebView.postMessage(JSON.stringify({
        type: 'trackingSeeded',
        requestId: msg.requestId
      }));
    }

  } catch(err) {
    window.ReactNativeWebView.postMessage(JSON.stringify({
      type: 'error',
      requestId: activeRequestId,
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

const FRAME_BASE64_TIMEOUT_MS = 10000;
const VISION_CONTROL_TIMEOUT_MS = 10000;
const VISION_DETECTION_TIMEOUT_MS = 12000;
const visionRequestBroker = new VisionRequestBroker();

type ReadyWaiter = {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

let readyWaiters: ReadyWaiter[] = [];

function resolveReadyWaiters(): void {
  const waiters = readyWaiters;
  readyWaiters = [];
  for (const waiter of waiters) {
    clearTimeout(waiter.timer);
    waiter.resolve();
  }
}

export function handleVisionMessage(event: any) {
  try {
    const msg = JSON.parse(event.nativeEvent.data);
    if (msg.type === "ready") {
      resolveReadyWaiters();
      return;
    }
    visionRequestBroker.handle(msg);
  } catch {}
}

export function rejectPendingVisionRequests(error: Error): void {
  visionRequestBroker.rejectAll(error);
}

export function cancelVisionEngineWaiters(error: Error): void {
  visionRequestBroker.rejectAll(error);
  const waiters = readyWaiters;
  readyWaiters = [];
  for (const waiter of waiters) {
    clearTimeout(waiter.timer);
    waiter.reject(error);
  }
}

function sendAndWait(
  webview: RefObject<WebView | null>,
  message: any,
  responseType: string,
  timeoutMs: number = 30000
): Promise<any> {
  const request = visionRequestBroker.create(responseType, timeoutMs);
  const target = webview.current;
  if (!target) {
    visionRequestBroker.reject(
      request.requestId,
      new Error("Vision engine is unavailable")
    );
    return request.promise;
  }
  try {
    target.postMessage(
      JSON.stringify({ ...message, requestId: request.requestId })
    );
  } catch (error) {
    visionRequestBroker.reject(
      request.requestId,
      error instanceof Error ? error : new Error("Vision engine post failed")
    );
  }
  return request.promise;
}

export function waitForReady(timeoutMs: number = 10000): Promise<void> {
  return new Promise((resolve, reject) => {
    const waiter: ReadyWaiter = {
      resolve,
      reject,
      timer: setTimeout(() => {
        const idx = readyWaiters.indexOf(waiter);
        if (idx < 0) return;
        readyWaiters.splice(idx, 1);
        reject(new Error(`Vision engine did not become ready in ${timeoutMs} ms`));
      }, timeoutMs),
    };
    readyWaiters.push(waiter);
  });
}

// Convert local URI to base64. One native call via expo-file-system —
// avoids a fetch+Blob+FileReader round-trip per frame in the hot loop.
async function uriToBase64(uri: string): Promise<string> {
  return withTimeout(
    FileSystem.readAsStringAsync(uri, {
      encoding: FileSystem.EncodingType.Base64,
    }),
    FRAME_BASE64_TIMEOUT_MS,
    "Frame base64 read"
  );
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
    VISION_DETECTION_TIMEOUT_MS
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
    "colorProfile",
    VISION_CONTROL_TIMEOUT_MS
  );
  return result.profile;
}

export async function detectBalls(
  webview: RefObject<WebView | null>,
  frameUri: string,
  balls: { id: number; profile: ColorProfile }[],
  frameIndex: number,
  timeSec?: number
): Promise<{
  results: { ballId: number; detection: Detection | null }[];
  stripSignals: {
    ballId: number;
    samples: {
      regionId: string;
      angleDeg: number;
      brightness: number;
      rawBrightness: number;
      globalBrightness: number;
      edgeEnergy: number;
      contrast: number;
      pixels: number;
      usableFraction: number;
      registrationX?: number;
      registrationY?: number;
      registrationConfidence?: number;
      tetherMaskedFraction?: number;
      staticMaskedFraction?: number;
    }[];
  }[];
  timing: {
    base64ReadMs: number;
    visionMs: number;
    totalMs: number;
  };
}> {
  const totalStartedAt = Date.now();
  const base64StartedAt = totalStartedAt;
  const base64 = await uriToBase64(frameUri);
  const base64ReadMs = Date.now() - base64StartedAt;

  // One bridge round-trip per frame: load + detect in a single message.
  const visionStartedAt = Date.now();
  const result = await sendAndWait(
    webview,
    { type: "loadAndDetect", base64, balls, frameIndex, timeSec },
    "detections",
    VISION_DETECTION_TIMEOUT_MS
  );
  const visionMs = Date.now() - visionStartedAt;

  return {
    results: result.results,
    stripSignals: result.stripSignals ?? [],
    timing: {
      base64ReadMs,
      visionMs,
      totalMs: Date.now() - totalStartedAt,
    },
  };
}

export async function resetTracking(
  webview: RefObject<WebView | null>
): Promise<void> {
  await sendAndWait(
    webview,
    { type: "resetTracking" },
    "trackingReset",
    VISION_CONTROL_TIMEOUT_MS
  );
}

export async function seedTracking(
  webview: RefObject<WebView | null>,
  ballId: number,
  x: number,
  y: number,
  pixelDiameter: number,
  frameIndex: number = 0,
  timeSec?: number
): Promise<void> {
  await sendAndWait(
    webview,
    {
      type: "seedTracking",
      ballId,
      x,
      y,
      pixelDiameter,
      frameIndex,
      timeSec,
    },
    "trackingSeeded",
    VISION_CONTROL_TIMEOUT_MS
  );
}
