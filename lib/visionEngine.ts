import { RefObject } from "react";
import { WebView } from "react-native-webview";
import * as FileSystem from "expo-file-system/legacy";
import { ColorProfile, Detection } from "./ballDetector";
import { withTimeout } from "./asyncTimeout";
import { VisionRequestBroker } from "./visionRequestBroker";
// The entire image processing engine runs inside this WebView HTML.
// No pixels ever leave the WebView — only small result objects come back.

export const VISION_ENGINE_HTML = `
<!DOCTYPE html>
<html>
<body>
<canvas id="main"></canvas>
<canvas id="crop"></canvas>
<script>

const mainCanvas = document.getElementById('main');
const mainCtx = mainCanvas.getContext('2d', { willReadFrequently: true });
const cropCanvas = document.getElementById('crop');
const cropCtx = cropCanvas.getContext('2d', { willReadFrequently: true });

let lastDetections = {};
// PXD2, P2 and the appearance profile of the section being tracked. Replaced
// wholesale when the next section begins; never modified inside a section.
let sectionAnchors = {};
let waterRegions = {};

// Expected size range, as multiples of the section's fixed PXD2. A candidate
// outside it is not rejected: a wave can cover most of the ball, or merge it
// with same-coloured glare. It only sends the search wider to look for a
// better candidate, and is kept if none turns up.
const MIN_TRACK_SIZE_RATIO = 0.5;
const MAX_TRACK_SIZE_RATIO = 2;
// Smallest visible share of the ball worth treating as a candidate at all;
// below this a blob is a speck of colour, not a covered ball.
const MIN_VISIBLE_BALL_FRACTION = 1 / 16;
// Below this visible share the blob's own circle fit is pulled toward the
// part that shows, so the centre is refit with the known PXD2 radius instead.
const OCCLUDED_BALL_FRACTION = 0.92;
// A whole ball that merely drifted farther away is also small, but its
// outline is still a clean circle. A covered one has a straight waterline
// edge that its own circle fit cannot follow, so the fit residual tells the
// two apart: about 0.4 px for a clean outline, over 1 px with a waterline.
const OCCLUDED_MIN_RESIDUAL_PX = 0.6;
const OCCLUDED_MIN_RESIDUAL_RATIO = 0.05;
const KNOWN_RADIUS_REFINE_ITERATIONS = 10;
// Search radii, also as multiples of PXD2. The wider pass runs only when the
// first one found nothing acceptable, or only a candidate of unexpected size.
const PRIMARY_SEARCH_DIAMETERS = 3;
const EXPANDED_SEARCH_DIAMETERS = 4;
// Confidence that settles the frame on the first pass, and the floor below
// which even the widened search is treated as "no acceptable candidate".
const ACCEPT_CONFIDENCE = 0.22;
const MIN_CANDIDATE_CONFIDENCE = 0.12;
// Evidence tolerances. Wide enough for moving light on water, narrow enough
// that an obviously different colour scores near zero.
const COLOR_MEAN_TOLERANCE = 70;
const LUMINANCE_MEAN_TOLERANCE = 60;
const DIAMETER_TOLERANCE_RATIO = 0.35;
const CANDIDATE_LIMIT = 6;
// Water ROI: one square, one fifth of the frame wide, centred on the section's
// Circling2 anchor P2 and held still in image coordinates for the whole
// section. Split 2x2, with the tracked ball masked out of every cell.
const WATER_ROI_WIDTH_RATIO = 1 / 5;
const WATER_ROI_MIN_WIDTH_PX = 48;
const WATER_CELL_SAMPLE_STEP_PX = 2;
const WATER_CELL_MIN_SAMPLES = 24;
const WATER_MIN_USABLE_FRACTION = 0.35;
// Margin added around the tracked ball before any water is read.
const WATER_BALL_MARGIN_RATIO = 0.35;
const WATER_BALL_MIN_MARGIN_PX = 6;
// Specular glare rejection. This is not a "water must be blue" rule: it drops
// blown-out near-white highlights whatever colour the water itself is.
const WATER_SPECULAR_LUMINANCE = 235;
const WATER_SPECULAR_CHROMA = 28;
// Above this the cell no longer looks like the water it was baselined on.
const WATER_CHROMA_STABLE_DISTANCE = 0.12;
// Circling2 edge snap. Rays from the drawn circle's centre find where the
// ball's colour gives way to the water's, to a fraction of a pixel; a circle
// fitted to those edge points becomes the suggested PXD2 circle.
const EDGE_SNAP_RAYS = 96;
const EDGE_SNAP_STEP_PX = 0.25;
// Each side of a ray sample is averaged over this length before the
// inside-minus-outside drop is taken, so JPEG noise doesn't pick the edge.
const EDGE_SNAP_WINDOW_PX = 1.5;
// How far either side of the current radius a ray looks: wide on the first
// pass so a roughly drawn circle still finds the edge, then tight.
const EDGE_SNAP_FIRST_SPAN_RATIO = 0.6;
const EDGE_SNAP_REFINE_SPAN_RATIO = 0.25;
const EDGE_SNAP_MIN_SPAN_PX = 3;
const EDGE_SNAP_PASSES = 3;
// Ball colour is read inside this share of the radius, water in a ring
// just past the search span.
const EDGE_SNAP_INSIDE_RATIO = 0.5;
// RGB distance between ball and water below which there is no edge to find.
const EDGE_SNAP_MIN_CONTRAST = 20;
// Smallest drop across a ray, as a share of the ball-to-water contrast.
const EDGE_SNAP_MIN_DROP = 0.3;
const EDGE_SNAP_MIN_INLIER_PX = 0.75;
// The fitted circle must be backed by this share of the rays, spread over
// at least this many of eight compass sectors.
const EDGE_SNAP_MIN_SUPPORT = 0.55;
const EDGE_SNAP_MIN_SECTORS = 6;
// A drawn outline point counts as on the edge within this distance of it.
const EDGE_ON_CIRCLE_PX = 0.75;
const EDGE_ON_CIRCLE_RATIO = 0.03;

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
  // Absolute (non-normalized) appearance sums. The chromatic sums above throw
  // away overall intensity, so they cannot answer "what color and how bright
  // was this ball" on their own.
  const colorSum = [0, 0, 0];
  let luminanceSum = 0;
  let satSum = 0;
  let valueSum = 0;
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
        colorSum[channel] += d[i + channel];
      }
      luminanceSum += 0.2126 * d[i] + 0.7152 * d[i+1] + 0.0722 * d[i+2];
      satSum += hsv.s;
      valueSum += hsv.v;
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
    colorMean: colorSum.map(function(value) { return value / count; }),
    luminanceMean: luminanceSum / count,
    saturationMean: satSum / count,
    valueMean: valueSum / count,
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
    // satRange/valRange stay the sensitivity-expanded *matching* windows the
    // backprojector uses. measuredSatRange/measuredValRange keep the ranges
    // actually observed inside the circle, which is what the appearance
    // profile is supposed to record.
    satRange: [
      Math.max(foreground.satMin - sp.satExpand, 0),
      Math.min(foreground.satMax + sp.satExpand, 100)
    ],
    valRange: [
      Math.max(foreground.valMin - sp.valExpand, 3),
      Math.min(foreground.valMax + sp.valExpand, 100)
    ],
    measuredSatRange: [foreground.satMin, foreground.satMax],
    measuredValRange: [foreground.valMin, foreground.valMax],
    huePeak: peakBin * 10 + 5,
    averageHue: colorAverage && colorAverage.averageHue !== null
      ? Math.round(colorAverage.averageHue)
      : peakBin * 10 + 5,
    sensitivity: sensitivity || 'med',
    foregroundChromaticMean: foreground.chromaticMean,
    foregroundChromaticStd: foreground.chromaticStd,
    // C and B for the ball itself. Both come from the inner-92% foreground
    // sample, not the whole circle, so rim water cannot pull them.
    foregroundColorMean: foreground.colorMean,
    foregroundLuminanceMean: foreground.luminanceMean,
    foregroundSaturationMean: foreground.saturationMean,
    foregroundValueMean: foreground.valueMean,
    foregroundSampleCount: foreground.count,
    backgroundChromaticMean: background ? background.chromaticMean : null,
    backgroundChromaticStd: background ? background.chromaticStd : null,
    backgroundHueHist: background ? background.hueHist : null,
    backgroundColorMean: background ? background.colorMean : null,
    backgroundLuminanceMean: background ? background.luminanceMean : null,
    backgroundSaturationMean: background ? background.saturationMean : null,
    backgroundValueMean: background ? background.valueMean : null,
    backgroundSatRange: background
      ? [background.satMin, background.satMax]
      : null,
    backgroundValRange: background
      ? [background.valMin, background.valMax]
      : null,
    backgroundSampleCount: background ? background.count : 0,
    sampleRadiusPx: safeRadius,
    // Recorded so a later section can confirm it profiled the same way.
    foregroundRadiusFraction: 0.92,
    backgroundRingFraction: [1.18, 1.75]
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

// ---- CONNECTED COMPONENTS (flood fill) ----

function findBlobs(connectivityMask, w, h, minSize, measurementMask, scoreMap, imageData) {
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
      const pixels = imageData ? imageData.data : null;
      let redSum = 0, greenSum = 0, blueSum = 0, luminanceSum = 0;
      for (let pixelIndex = 0; pixelIndex < componentPixels.length; pixelIndex++) {
        const index = componentPixels[pixelIndex];
        if (!rawMask[index]) continue;
        const px = index % w;
        const py = Math.floor(index / w);
        sumX += px;
        sumY += py;
        count++;
        colorScore += scoreMap ? scoreMap[index] : 1;
        if (pixels) {
          const offset = index * 4;
          const red = pixels[offset];
          const green = pixels[offset + 1];
          const blue = pixels[offset + 2];
          redSum += red;
          greenSum += green;
          blueSum += blue;
          luminanceSum += 0.2126 * red + 0.7152 * green + 0.0722 * blue;
        }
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
          meanColorScore: colorScore / count,
          colorMean: pixels
            ? [redSum / count, greenSum / count, blueSum / count]
            : null,
          luminanceMean: pixels ? luminanceSum / count : null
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

/**
 * Centre of a partly covered ball, from its known radius. Water hides part of
 * the disc, so the visible blob's own circle sits toward the part that shows,
 * and the straight edge where water cuts across can pass right through the
 * true centre, so no weighting of a single fit separates the two kinds of
 * edge. Instead every edge pixel votes for all the places a PXD2-sized ball's
 * centre could be from it (a known-radius Hough transform). Votes from the
 * exposed outline pile up on the true centre while votes from the waterline
 * scatter. The winning cell is then refined by a fixed-radius least-squares
 * fit to the edge pixels lying on that circle.
 */
function fitKnownRadiusCenter(mask, w, h, blob, radius) {
  const points = [];
  const minX = Math.max(0, blob.minX);
  const maxX = Math.min(w - 1, blob.maxX);
  const minY = Math.max(0, blob.minY);
  const maxY = Math.min(h - 1, blob.maxY);
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      if (!mask[y * w + x]) continue;
      const edge =
        x === 0 || y === 0 || x === w - 1 || y === h - 1 ||
        !mask[y * w + x - 1] || !mask[y * w + x + 1] ||
        !mask[(y - 1) * w + x] || !mask[(y + 1) * w + x];
      if (edge) points.push(x + 0.5, y + 0.5);
    }
  }
  if (points.length < 12) return null;
  // Edge pixel centres sit about half a pixel inside the drawn outline.
  const edgeRadius = Math.max(0.5, radius - 0.5);

  const cell = Math.max(0.5, radius / 24);
  const originX = minX - radius - 1;
  const originY = minY - radius - 1;
  const gridW = Math.ceil((maxX - minX + 2 * radius + 3) / cell);
  const gridH = Math.ceil((maxY - minY + 2 * radius + 3) / cell);
  const votes = new Float32Array(gridW * gridH);
  const angleCount = Math.max(16, Math.ceil((2 * Math.PI * edgeRadius) / cell));
  for (let i = 0; i < points.length; i += 2) {
    for (let k = 0; k < angleCount; k++) {
      const angle = (2 * Math.PI * k) / angleCount;
      const gx = Math.round(
        (points[i] + edgeRadius * Math.cos(angle) - originX) / cell
      );
      const gy = Math.round(
        (points[i + 1] + edgeRadius * Math.sin(angle) - originY) / cell
      );
      if (gx >= 0 && gy >= 0 && gx < gridW && gy < gridH) {
        votes[gy * gridW + gx] += 1;
      }
    }
  }
  let bestVotes = -1;
  let cx = 0;
  let cy = 0;
  for (let gy = 1; gy < gridH - 1; gy++) {
    for (let gx = 1; gx < gridW - 1; gx++) {
      let total = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          total += votes[(gy + dy) * gridW + gx + dx];
        }
      }
      if (total > bestVotes) {
        bestVotes = total;
        cx = originX + gx * cell;
        cy = originY + gy * cell;
      }
    }
  }

  const inlierTolerance = Math.max(1.5, 0.1 * radius);
  for (
    let iteration = 0;
    iteration < KNOWN_RADIUS_REFINE_ITERATIONS;
    iteration++
  ) {
    let a11 = 0, a12 = 0, a22 = 0, b1 = 0, b2 = 0, used = 0;
    for (let i = 0; i < points.length; i += 2) {
      const dx = points[i] - cx;
      const dy = points[i + 1] - cy;
      const distance = Math.hypot(dx, dy);
      const residual = distance - edgeRadius;
      if (distance < 1e-6 || Math.abs(residual) > inlierTolerance) continue;
      const jx = -dx / distance;
      const jy = -dy / distance;
      a11 += jx * jx;
      a12 += jx * jy;
      a22 += jy * jy;
      b1 -= jx * residual;
      b2 -= jy * residual;
      used++;
    }
    const det = a11 * a22 - a12 * a12;
    if (used < 6 || !(Math.abs(det) > 1e-9)) break;
    const stepX = (a22 * b1 - a12 * b2) / det;
    const stepY = (a11 * b2 - a12 * b1) / det;
    cx += stepX;
    cy += stepY;
    if (Math.hypot(stepX, stepY) < 0.01) break;
  }
  if (!Number.isFinite(cx) || !Number.isFinite(cy)) return null;
  return { x: cx, y: cy };
}

// ---- CIRCLING2 EDGE SNAP ----

/** RGB at a sub-pixel point; pixel centres sit at integer + 0.5. */
function sampleRgbBilinear(image, x, y) {
  const fx = x - 0.5;
  const fy = y - 0.5;
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  if (x0 < 0 || y0 < 0 || x0 + 1 >= image.width || y0 + 1 >= image.height) {
    return null;
  }
  const tx = fx - x0;
  const ty = fy - y0;
  const data = image.data;
  const i00 = (y0 * image.width + x0) * 4;
  const i01 = i00 + image.width * 4;
  const out = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const top = data[i00 + c] * (1 - tx) + data[i00 + 4 + c] * tx;
    const bottom = data[i01 + c] * (1 - tx) + data[i01 + 4 + c] * tx;
    out[c] = top * (1 - ty) + bottom * ty;
  }
  return out;
}

/** Mean RGB of the pixels whose centres lie between two radii. */
function meanRgbInRing(image, cx, cy, innerRadius, outerRadius) {
  const minX = Math.max(0, Math.floor(cx - outerRadius));
  const maxX = Math.min(image.width - 1, Math.ceil(cx + outerRadius));
  const minY = Math.max(0, Math.floor(cy - outerRadius));
  const maxY = Math.min(image.height - 1, Math.ceil(cy + outerRadius));
  const sum = [0, 0, 0];
  let count = 0;
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      const distance = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      if (distance < innerRadius || distance > outerRadius) continue;
      const index = (y * image.width + x) * 4;
      sum[0] += image.data[index];
      sum[1] += image.data[index + 1];
      sum[2] += image.data[index + 2];
      count++;
    }
  }
  if (count === 0) return null;
  return [sum[0] / count, sum[1] / count, sum[2] / count];
}

/**
 * Distance along one ray to the ball's edge: the point where the colour,
 * projected onto the ball-minus-water direction, drops the most. The drop is
 * taken between windows either side of each sample and its peak refined to a
 * fraction of a sample, which puts it at the middle of a blurred edge.
 */
function edgeAlongRay(image, cx, cy, ux, uy, sMin, sMax, outside, axis) {
  const values = [];
  for (let s = sMin; s <= sMax + 1e-9; s += EDGE_SNAP_STEP_PX) {
    const rgb = sampleRgbBilinear(image, cx + ux * s, cy + uy * s);
    if (!rgb) return null;
    values.push(
      (rgb[0] - outside[0]) * axis[0] +
      (rgb[1] - outside[1]) * axis[1] +
      (rgb[2] - outside[2]) * axis[2]
    );
  }
  const half = Math.max(1, Math.round(EDGE_SNAP_WINDOW_PX / EDGE_SNAP_STEP_PX));
  if (values.length < 2 * half + 3) return null;
  const prefix = [0];
  for (let i = 0; i < values.length; i++) prefix.push(prefix[i] + values[i]);
  const drops = [];
  let best = -Infinity;
  let bestIndex = -1;
  for (let k = half; k < values.length - half; k++) {
    const inner = (prefix[k] - prefix[k - half]) / half;
    const outer = (prefix[k + half + 1] - prefix[k + 1]) / half;
    const drop = inner - outer;
    drops[k] = drop;
    if (drop > best) {
      best = drop;
      bestIndex = k;
    }
  }
  if (bestIndex < 0 || best < EDGE_SNAP_MIN_DROP) return null;
  let offset = 0;
  const before = drops[bestIndex - 1];
  const after = drops[bestIndex + 1];
  if (before !== undefined && after !== undefined) {
    const curvature = before - 2 * best + after;
    if (curvature < 0) {
      offset = clampValue(0.5 * (before - after) / curvature, -0.5, 0.5);
    }
  }
  return sMin + (bestIndex + offset) * EDGE_SNAP_STEP_PX;
}

/** Algebraic least-squares circle through the kept points, or null. */
function fitCircleToPoints(xs, ys, keep, originX, originY) {
  let suu = 0, suv = 0, su1 = 0, svv = 0, sv1 = 0, s11 = 0;
  let rhsU = 0, rhsV = 0, rhs1 = 0;
  for (let i = 0; i < xs.length; i++) {
    if (!keep[i]) continue;
    const u = xs[i] - originX;
    const v = ys[i] - originY;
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
  }
  if (s11 < 6) return null;
  const fit = solve3x3(
    [
      [suu, suv, su1],
      [suv, svv, sv1],
      [su1, sv1, s11],
    ],
    [rhsU, rhsV, rhs1]
  );
  if (!fit) return null;
  const centerU = -fit[0] / 2;
  const centerV = -fit[1] / 2;
  const radiusSq = centerU * centerU + centerV * centerV - fit[2];
  if (!(radiusSq > 0)) return null;
  return {
    x: originX + centerU,
    y: originY + centerV,
    radius: Math.sqrt(radiusSq),
  };
}

/**
 * Circling2 helper. Finds the ball's edge around a roughly drawn circle and
 * fits a circle to it, and scores the drawn circle by the share of its
 * outline that lies on that edge. Coordinates are in the given image.
 * Returns { drawnFit, snapped }, with snapped null when no clear ball edge
 * backs a fit (low contrast, too few rays, or edge on only one side).
 */
function fitBallEdge(image, x, y, radius) {
  const drawnTolerance = Math.max(
    EDGE_ON_CIRCLE_PX,
    EDGE_ON_CIRCLE_RATIO * radius
  );
  let cx = x;
  let cy = y;
  let r = radius;
  let drawnFit = 0;
  let snapped = null;
  for (let pass = 0; pass < EDGE_SNAP_PASSES; pass++) {
    const span = Math.max(
      EDGE_SNAP_MIN_SPAN_PX,
      (pass === 0 ? EDGE_SNAP_FIRST_SPAN_RATIO : EDGE_SNAP_REFINE_SPAN_RATIO) * r
    );
    const inside = meanRgbInRing(
      image, cx, cy, 0, Math.max(1, EDGE_SNAP_INSIDE_RATIO * r)
    );
    const ringStart = r + span + 1;
    const outside = meanRgbInRing(
      image, cx, cy, ringStart, ringStart + Math.max(2, 0.5 * r)
    );
    if (!inside || !outside) return { drawnFit: drawnFit, snapped: null };
    const contrast = Math.hypot(
      inside[0] - outside[0],
      inside[1] - outside[1],
      inside[2] - outside[2]
    );
    if (contrast < EDGE_SNAP_MIN_CONTRAST) {
      return { drawnFit: drawnFit, snapped: null };
    }
    // Scaled so the ball reads 1 and the water 0 along every ray.
    const axis = [
      (inside[0] - outside[0]) / (contrast * contrast),
      (inside[1] - outside[1]) / (contrast * contrast),
      (inside[2] - outside[2]) / (contrast * contrast),
    ];

    const xs = [];
    const ys = [];
    const angles = [];
    let onDrawn = 0;
    for (let k = 0; k < EDGE_SNAP_RAYS; k++) {
      const angle = (2 * Math.PI * k) / EDGE_SNAP_RAYS;
      const ux = Math.cos(angle);
      const uy = Math.sin(angle);
      const distance = edgeAlongRay(
        image, cx, cy, ux, uy, Math.max(0.5, r - span), r + span, outside, axis
      );
      if (distance === null) continue;
      if (pass === 0 && Math.abs(distance - radius) <= drawnTolerance) {
        onDrawn++;
      }
      xs.push(cx + ux * distance);
      ys.push(cy + uy * distance);
      angles.push(angle);
    }
    if (pass === 0) drawnFit = onDrawn / EDGE_SNAP_RAYS;
    if (xs.length < 6) return { drawnFit: drawnFit, snapped: null };

    // Start from the current centre and the median edge distance, then refit
    // on the points near each circle so foam, glare and a waterline drop out.
    const distances = xs.map(function(px, i) {
      return Math.hypot(px - cx, ys[i] - cy);
    });
    let circle = { x: cx, y: cy, radius: medianValue(distances) };
    let keep = [];
    for (let iteration = 0; iteration < 4; iteration++) {
      const residuals = xs.map(function(px, i) {
        return Math.abs(Math.hypot(px - circle.x, ys[i] - circle.y) - circle.radius);
      });
      const spread = 1.4826 * medianValue(residuals);
      const threshold = Math.max(EDGE_SNAP_MIN_INLIER_PX, 3 * spread);
      keep = residuals.map(function(residual) { return residual <= threshold; });
      const next = fitCircleToPoints(xs, ys, keep, circle.x, circle.y);
      if (!next) return { drawnFit: drawnFit, snapped: null };
      circle = next;
    }
    const residuals = xs.map(function(px, i) {
      return Math.abs(Math.hypot(px - circle.x, ys[i] - circle.y) - circle.radius);
    });
    const tolerance = Math.max(
      EDGE_SNAP_MIN_INLIER_PX,
      3 * 1.4826 * medianValue(residuals)
    );
    let inliers = 0;
    const sectors = new Uint8Array(8);
    for (let i = 0; i < residuals.length; i++) {
      if (residuals[i] > tolerance) continue;
      inliers++;
      sectors[Math.min(7, Math.floor((angles[i] / (2 * Math.PI)) * 8))] = 1;
    }
    let sectorCount = 0;
    for (let s = 0; s < 8; s++) sectorCount += sectors[s];
    const support = inliers / EDGE_SNAP_RAYS;
    if (
      support < EDGE_SNAP_MIN_SUPPORT ||
      sectorCount < EDGE_SNAP_MIN_SECTORS ||
      !(circle.radius >= 1.5) ||
      Math.hypot(circle.x - cx, circle.y - cy) > r
    ) {
      return { drawnFit: drawnFit, snapped: null };
    }
    cx = circle.x;
    cy = circle.y;
    r = circle.radius;
    snapped = { x: cx, y: cy, radius: r, support: support };
  }
  return { drawnFit: drawnFit, snapped: snapped };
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

/**
 * The section's water ROI: a square of width frameWidth/5 centred on P2, split
 * into a 2x2 grid. Built once when the section starts and never moved, so the
 * cells sample the same patch of image for the whole section even as the ball
 * drifts around inside them.
 */
function buildWaterRoi(w, h, anchorX, anchorY) {
  const size = Math.max(
    WATER_ROI_MIN_WIDTH_PX,
    Math.min(Math.min(w, h), Math.round(w * WATER_ROI_WIDTH_RATIO))
  );
  const half = size / 2;
  const centerX = clampValue(anchorX, half, w - half);
  const centerY = clampValue(anchorY, half, h - half);
  const left = Math.round(centerX - half);
  const top = Math.round(centerY - half);
  const cellWidth = Math.floor(size / 2);
  const cellHeight = Math.floor(size / 2);
  const cells = [];
  for (let row = 0; row < 2; row++) {
    for (let col = 0; col < 2; col++) {
      cells.push({
        id: 'r' + row + 'c' + col,
        left: left + col * cellWidth,
        top: top + row * cellHeight,
        width: cellWidth,
        height: cellHeight
      });
    }
  }
  return { left: left, top: top, size: size, cells: cells, baselines: {} };
}

/**
 * Reads one grid cell. Returns null when too little clean water is left after
 * the ball mask and specular rejection have taken their share.
 */
function sampleWaterCell(
  imageData,
  cell,
  ballX,
  ballY,
  excludeRadius
) {
  const w = imageData.width;
  const h = imageData.height;
  const d = imageData.data;
  const excludeRadiusSq = excludeRadius * excludeRadius;
  const luminances = [];
  const reds = [];
  const greens = [];
  const blues = [];
  const saturations = [];
  // Hue is circular, so it is accumulated as a vector and weighted by
  // saturation: a near-grey pixel has a hue but it means very little.
  let hueX = 0, hueY = 0, hueWeight = 0;
  let attempted = 0;

  for (
    let y = cell.top;
    y < cell.top + cell.height;
    y += WATER_CELL_SAMPLE_STEP_PX
  ) {
    if (y < 0 || y >= h) continue;
    for (
      let x = cell.left;
      x < cell.left + cell.width;
      x += WATER_CELL_SAMPLE_STEP_PX
    ) {
      if (x < 0 || x >= w) continue;
      attempted++;
      const dx = x - ballX;
      const dy = y - ballY;
      if (dx * dx + dy * dy <= excludeRadiusSq) continue;

      const index = (y * w + x) * 4;
      const red = d[index];
      const green = d[index + 1];
      const blue = d[index + 2];
      const luminance = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
      const chroma =
        Math.max(red, green, blue) - Math.min(red, green, blue);
      if (
        luminance >= WATER_SPECULAR_LUMINANCE &&
        chroma <= WATER_SPECULAR_CHROMA
      ) {
        continue;
      }
      const total = Math.max(1, red + green + blue);
      luminances.push(luminance);
      reds.push(red / total);
      greens.push(green / total);
      blues.push(blue / total);
      const hsv = rgbToHsv(red, green, blue);
      saturations.push(hsv.s);
      if (hsv.s >= 2) {
        const weight = hsv.s / 100;
        const radians = hsv.h * Math.PI / 180;
        hueX += Math.cos(radians) * weight;
        hueY += Math.sin(radians) * weight;
        hueWeight += weight;
      }
    }
  }

  if (attempted === 0 || luminances.length < WATER_CELL_MIN_SAMPLES) {
    return null;
  }
  const usableFraction = luminances.length / attempted;
  if (usableFraction < WATER_MIN_USABLE_FRACTION) return null;

  const luminance = medianValue(luminances);
  let sumSq = 0;
  for (let i = 0; i < luminances.length; i++) {
    const delta = luminances[i] - luminance;
    sumSq += delta * delta;
  }
  return {
    luminance: luminance,
    rn: medianValue(reds),
    gn: medianValue(greens),
    bn: medianValue(blues),
    saturation: medianValue(saturations),
    hue: hueWeight > 0
      ? (Math.atan2(hueY, hueX) * 180 / Math.PI + 360) % 360
      : null,
    contrast: Math.sqrt(sumSq / luminances.length),
    usableFraction: usableFraction
  };
}

/**
 * Per-cell brightness series for one frame. The ROI stays put; only the ball
 * mask follows the tracked ball. Each cell is reported relative to the local
 * baseline colour and brightness recorded on the section's anchor frame, and
 * carries how far its colour has drifted from that baseline so a cell that
 * stops looking like water can be discounted later.
 */
function measureWaterCells(
  imageData,
  ballId,
  ballX,
  ballY,
  ballDiameter
) {
  const anchor = sectionAnchors[ballId];
  if (!anchor) return [];
  if (!waterRegions[ballId]) {
    waterRegions[ballId] = buildWaterRoi(
      imageData.width,
      imageData.height,
      anchor.centerX,
      anchor.centerY
    );
  }
  const roi = waterRegions[ballId];
  const diameter = Math.max(1, ballDiameter);
  const excludeRadius =
    diameter / 2 +
    Math.max(WATER_BALL_MIN_MARGIN_PX, diameter * WATER_BALL_MARGIN_RATIO);
  const out = [];

  for (let idx = 0; idx < roi.cells.length; idx++) {
    const cell = roi.cells[idx];
    const sample = sampleWaterCell(
      imageData,
      cell,
      ballX,
      ballY,
      excludeRadius
    );
    if (!sample) continue;

    let baseline = roi.baselines[cell.id];
    if (!baseline) {
      baseline = {
        luminance: sample.luminance,
        rn: sample.rn,
        gn: sample.gn,
        bn: sample.bn,
        hue: sample.hue
      };
      roi.baselines[cell.id] = baseline;
    }

    const chromaDistance = Math.sqrt(
      Math.pow(sample.rn - baseline.rn, 2) +
      Math.pow(sample.gn - baseline.gn, 2) +
      Math.pow(sample.bn - baseline.bn, 2)
    );
    // Hue wraps at 360, which would put a step in the middle of the series
    // and ruin the fit. Report it as a signed deviation from this cell's
    // baseline hue instead, so it is a small continuous signal around zero.
    let hueShift = 0;
    if (sample.hue !== null && baseline.hue !== null) {
      hueShift = ((sample.hue - baseline.hue + 540) % 360) - 180;
    }
    out.push({
      regionId: cell.id,
      brightness:
        (sample.luminance - baseline.luminance) /
        Math.max(12, baseline.luminance),
      saturation: sample.saturation,
      hueShift: hueShift,
      rn: sample.rn,
      gn: sample.gn,
      bn: sample.bn,
      contrast: sample.contrast,
      usableFraction: sample.usableFraction,
      baselineLuminance: baseline.luminance,
      chromaDistance: chromaDistance,
      chromaStable: chromaDistance <= WATER_CHROMA_STABLE_DISTANCE
    });
  }

  return out;
}

// ---- SECTION-ANCHORED BALL TRACKING ----
//
// Every analysis section is tracked with its own Circling2 anchor: a fixed
// PXD2, the anchor centre P2, and a fixed appearance profile. Search starts at
// the most recent valid centre, never back at P2, and PXD2 never changes
// inside a section.

function gaussianScore(difference, tolerance) {
  const scaled = difference / Math.max(1e-6, tolerance);
  return Math.exp(-0.5 * scaled * scaled);
}

/** C2 agreement: mean blob colour against the circled ball's mean colour. */
function colorMeanScore(blob, profile) {
  if (!blob.colorMean || !profile.foregroundColorMean) return 0.5;
  let sumSq = 0;
  for (let channel = 0; channel < 3; channel++) {
    const delta =
      blob.colorMean[channel] - profile.foregroundColorMean[channel];
    sumSq += delta * delta;
  }
  return gaussianScore(Math.sqrt(sumSq), COLOR_MEAN_TOLERANCE);
}

/** B2 agreement, kept separate so a colour-cast change is not read as noise. */
function brightnessMeanScore(blob, profile) {
  if (
    blob.luminanceMean === null ||
    !Number.isFinite(profile.foregroundLuminanceMean)
  ) {
    return 0.5;
  }
  return gaussianScore(
    Math.abs(blob.luminanceMean - profile.foregroundLuminanceMean),
    LUMINANCE_MEAN_TOLERANCE
  );
}

/** Zeroes everything outside the circular search region. */
function maskToCircle(mask, w, h, centerX, centerY, radius) {
  const radiusSq = radius * radius;
  for (let y = 0; y < h; y++) {
    const dy = y + 0.5 - centerY;
    for (let x = 0; x < w; x++) {
      const dx = x + 0.5 - centerX;
      if (dx * dx + dy * dy > radiusSq) mask[y * w + x] = 0;
    }
  }
}

/**
 * Searches one circular region and returns the best candidate in it, already
 * circle-fitted and scored. Size is scored, never used to reject: widening the
 * search can only find a different, better blob, and never changes a small
 * one's fitted size.
 */
function searchRegionForBall(
  profile,
  pixelDiameter,
  searchCenterX,
  searchCenterY,
  searchRadius,
  fullW,
  fullH
) {
  const cropX = Math.max(0, Math.floor(searchCenterX - searchRadius));
  const cropY = Math.max(0, Math.floor(searchCenterY - searchRadius));
  const cropW = Math.min(
    Math.ceil(searchRadius * 2) + 1,
    fullW - cropX
  );
  const cropH = Math.min(
    Math.ceil(searchRadius * 2) + 1,
    fullH - cropY
  );
  if (cropW < 3 || cropH < 3) return null;

  cropCanvas.width = cropW;
  cropCanvas.height = cropH;
  cropCtx.drawImage(mainCanvas, cropX, cropY, cropW, cropH, 0, 0, cropW, cropH);
  const cropData = cropCtx.getImageData(0, 0, cropW, cropH);

  const bp = backproject(cropData, profile);
  maskToCircle(
    bp.mask,
    bp.width,
    bp.height,
    searchCenterX - cropX,
    searchCenterY - cropY,
    searchRadius
  );
  // One dilate bridges single-pixel gaps in a specular-flecked ball without
  // fusing it into neighbouring glare.
  const cleaned = dilate(bp.mask, bp.width, bp.height, 1);

  const ballArea = Math.PI * Math.pow(pixelDiameter / 2, 2);
  const minBlobSize = Math.max(
    3,
    Math.round(ballArea * MIN_VISIBLE_BALL_FRACTION)
  );
  const blobs = findBlobs(
    cleaned,
    bp.width,
    bp.height,
    minBlobSize,
    bp.mask,
    bp.scores,
    cropData
  );
  if (blobs.length === 0) return null;

  const sp = getSensParams(profile);
  const ranked = blobs
    .slice()
    .sort(function(a, b) {
      return (
        b.circularity * b.area * b.aspectRatio -
        a.circularity * a.area * a.aspectRatio
      );
    })
    .slice(0, CANDIDATE_LIMIT);

  let best = null;
  for (let idx = 0; idx < ranked.length; idx++) {
    const candidate = ranked[idx];
    const circle = refineBlobCircleFromMask(
      bp.mask,
      bp.width,
      bp.height,
      candidate
    );
    const radius = circle.diameter / 2;
    const relativeResidual = circle.residualPx / Math.max(1, radius);
    if (relativeResidual > 1) continue;

    // Size is evidence here, never a gate: a mostly covered ball is still the
    // ball. When too little of it shows for its own circle to be trusted, its
    // centre comes from the known PXD2 radius instead.
    const visibleFraction = candidate.area / Math.max(1, ballArea);
    let localX = circle.x;
    let localY = circle.y;
    const partlyHidden =
      visibleFraction < OCCLUDED_BALL_FRACTION &&
      circle.residualPx >
        Math.max(
          OCCLUDED_MIN_RESIDUAL_PX,
          OCCLUDED_MIN_RESIDUAL_RATIO * (pixelDiameter / 2)
        );
    if (partlyHidden) {
      const known = fitKnownRadiusCenter(
        bp.mask,
        bp.width,
        bp.height,
        candidate,
        pixelDiameter / 2
      );
      // A sliver too thin to vote reliably can land far off; the true centre
      // is never more than one ball radius from the visible part's own fit.
      if (
        known &&
        Math.hypot(known.x - circle.x, known.y - circle.y) <= pixelDiameter / 2
      ) {
        localX = known.x;
        localY = known.y;
      }
    }
    const centerX = cropX + localX;
    const centerY = cropY + localY;
    const distancePx = Math.hypot(
      centerX - searchCenterX,
      centerY - searchCenterY
    );

    const shapeScore =
      0.6 * candidate.circularity + 0.4 * candidate.aspectRatio;
    const residualScore = Math.max(0, 1 - relativeResidual / 0.5);
    const pixelColorScore = Math.min(
      1,
      candidate.meanColorScore / Math.max(0.001, sp.scoreThresh * 4)
    );
    const diameterScore = gaussianScore(
      circle.diameter / Math.max(1e-6, pixelDiameter) - 1,
      DIAMETER_TOLERANCE_RATIO
    );
    const distanceScore = gaussianScore(distancePx, 1.5 * pixelDiameter);

    const confidence = Math.max(
      0,
      Math.min(
        1,
        0.2 * shapeScore +
          0.15 * residualScore +
          0.1 * circle.edgeCoverage +
          0.15 * pixelColorScore +
          0.1 * colorMeanScore(candidate, profile) +
          0.08 * brightnessMeanScore(candidate, profile) +
          0.14 * diameterScore +
          0.08 * distanceScore
      )
    );

    if (!best || confidence > best.confidence) {
      best = {
        x: centerX,
        y: centerY,
        pixelDiameter: circle.diameter,
        confidence: confidence,
        localizationUncertaintyPx: circle.localizationUncertaintyPx,
        radiusUncertaintyPx: circle.radiusUncertaintyPx,
        circularity: candidate.circularity,
        circleResidualPx: circle.residualPx,
        visibleFraction: Math.min(1, visibleFraction),
        partlyHidden: partlyHidden
      };
    }
  }
  return best;
}

function updateTrack(ballId, result, frameIndex, timeSec) {
  result.frameIndex = frameIndex;
  result.timeSec = Number.isFinite(timeSec) ? timeSec : null;
  result.misses = 0;
  lastDetections[ballId] = result;
  return result;
}

// A missed frame is dropped, but the last valid centre is kept so the next
// search continues from where the ball actually was.
function markTrackMiss(ballId) {
  const prev = lastDetections[ballId];
  if (prev) prev.misses = (prev.misses || 0) + 1;
}

// ---- MAIN DETECTION PIPELINE ----

function detectBall(fallbackProfile, ballId, fullW, fullH, frameIndex, timeSec) {
  const anchor = sectionAnchors[ballId];
  if (!anchor) return null;
  const profile = anchor.profile || fallbackProfile;
  if (!profile) return null;
  const pixelDiameter = anchor.pixelDiameter;
  const prev = lastDetections[ballId] || null;
  const searchCenterX = prev ? prev.x : anchor.centerX;
  const searchCenterY = prev ? prev.y : anchor.centerY;

  const primary = searchRegionForBall(
    profile,
    pixelDiameter,
    searchCenterX,
    searchCenterY,
    PRIMARY_SEARCH_DIAMETERS * pixelDiameter,
    fullW,
    fullH
  );
  const primaryExpectedSize =
    primary &&
    primary.pixelDiameter >= MIN_TRACK_SIZE_RATIO * pixelDiameter &&
    primary.pixelDiameter <= MAX_TRACK_SIZE_RATIO * pixelDiameter;
  if (primary && primaryExpectedSize && primary.confidence >= ACCEPT_CONFIDENCE) {
    return updateTrack(ballId, primary, frameIndex, timeSec);
  }

  // Poor evidence, or a candidate outside the expected size: look again in a
  // wider region for a better one. The expanded region contains the first, so
  // whichever of the two scored higher wins, and an off-size candidate with
  // nothing better around it is kept rather than discarded.
  const expanded = searchRegionForBall(
    profile,
    pixelDiameter,
    searchCenterX,
    searchCenterY,
    EXPANDED_SEARCH_DIAMETERS * pixelDiameter,
    fullW,
    fullH
  );
  const best =
    expanded && (!primary || expanded.confidence >= primary.confidence)
      ? expanded
      : primary;
  if (best && best.confidence >= MIN_CANDIDATE_CONFIDENCE) {
    return updateTrack(ballId, best, frameIndex, timeSec);
  }

  markTrackMiss(ballId);
  return null;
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

    if (msg.type === 'snapBallCircle') {
      // Only the neighbourhood of the drawn circle is read off the canvas.
      const reach = Math.ceil(3 * msg.radius + 8);
      const x0 = Math.max(0, Math.floor(msg.x - reach));
      const y0 = Math.max(0, Math.floor(msg.y - reach));
      const x1 = Math.min(mainCanvas.width, Math.ceil(msg.x + reach));
      const y1 = Math.min(mainCanvas.height, Math.ceil(msg.y + reach));
      let fit = { drawnFit: 0, snapped: null };
      if (x1 - x0 > 2 && y1 - y0 > 2 && msg.radius > 0) {
        const image = mainCtx.getImageData(x0, y0, x1 - x0, y1 - y0);
        fit = fitBallEdge(image, msg.x - x0, msg.y - y0, msg.radius);
        if (fit.snapped) {
          fit.snapped.x += x0;
          fit.snapped.y += y0;
        }
      }
      window.ReactNativeWebView.postMessage(JSON.stringify({
        type: 'ballEdgeFit',
        requestId: msg.requestId,
        drawnFit: fit.drawnFit,
        snapped: fit.snapped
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
          if (det) {
            stripSignals.push({
              ballId: ball.id,
              samples: measureWaterCells(
                imageData,
                ball.id,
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
      sectionAnchors = {};
      waterRegions = {};
      window.ReactNativeWebView.postMessage(JSON.stringify({
        type: 'trackingReset',
        requestId: msg.requestId
      }));
    }

    if (msg.type === 'seedTracking') {
      // Begins a section: PXD2, P2 and the appearance profile all come from
      // this section's Circling2 anchor and stay fixed until the next one.
      sectionAnchors[msg.ballId] = {
        sectionIndex: Number.isFinite(msg.sectionIndex) ? msg.sectionIndex : 0,
        pixelDiameter: msg.pixelDiameter,
        centerX: msg.x,
        centerY: msg.y,
        profile: msg.profile || null
      };
      delete waterRegions[msg.ballId];
      lastDetections[msg.ballId] = {
        x: msg.x,
        y: msg.y,
        pixelDiameter: msg.pixelDiameter,
        confidence: 0.8,
        frameIndex: msg.frameIndex || 0,
        timeSec: Number.isFinite(msg.timeSec) ? msg.timeSec : null,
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

export type BallEdgeFit = {
  /** Share of the drawn circle's outline lying on the ball's found edge, 0–1. */
  drawnFit: number;
  /**
   * Circle fitted to the ball's edge, in the loaded image's pixels, with the
   * share of rays backing it; null when no clear edge was found.
   */
  snapped: { x: number; y: number; radius: number; support: number } | null;
};

/**
 * Finds the ball's edge around a roughly drawn circle on the loaded image
 * (Circling2) and scores how well the drawn circle sits on it.
 */
export async function measureBallEdgeFit(
  webview: RefObject<WebView | null>,
  x: number,
  y: number,
  radius: number
): Promise<BallEdgeFit> {
  const result = await sendAndWait(
    webview,
    { type: "snapBallCircle", x, y, radius },
    "ballEdgeFit",
    VISION_CONTROL_TIMEOUT_MS
  );
  return {
    drawnFit: Number.isFinite(result.drawnFit) ? result.drawnFit : 0,
    snapped: result.snapped ?? null,
  };
}

export async function detectBalls(
  webview: RefObject<WebView | null>,
  frameUri: string,
  balls: { id: number }[],
  frameIndex: number,
  timeSec?: number
): Promise<{
  results: { ballId: number; detection: Detection | null }[];
  stripSignals: {
    ballId: number;
    samples: {
      regionId: string;
      brightness: number;
      saturation: number;
      hueShift: number;
      rn: number;
      gn: number;
      bn: number;
      contrast: number;
      usableFraction: number;
      baselineLuminance?: number;
      chromaDistance?: number;
      chromaStable?: boolean;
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

/**
 * Starts an analysis section. PXD2, P2 and the Circling2 appearance profile
 * replace whatever the previous section installed and then stay fixed.
 */
export async function seedTracking(
  webview: RefObject<WebView | null>,
  ballId: number,
  x: number,
  y: number,
  pixelDiameter: number,
  frameIndex: number = 0,
  timeSec?: number,
  profile?: ColorProfile,
  sectionIndex: number = 0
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
      profile,
      sectionIndex,
    },
    "trackingSeeded",
    VISION_CONTROL_TIMEOUT_MS
  );
}
