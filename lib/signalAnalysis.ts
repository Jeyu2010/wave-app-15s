export type SineFit = {
  amplitude: number;   // pixels
  period: number;      // seconds
  frequency: number;   // Hz
  phase: number;       // radians, atan2(b, a)
  offset: number;      // C
  drift: number;       // y units per second
  fitError: number;    // mean squared residual
  confidence: number;  // R², clamped to [0, 1]
};

export type Sample = { frameIndex: number; y: number };

export type SpectralComponent = {
  period: number;      // seconds
  frequency: number;   // Hz
  amplitude: number;   // y units
  power: number;       // amplitude²
  powerShare: number;  // share among selected components
  confidence: number;  // single-component R², clamped to [0, 1]
  cycleCount: number;  // observed cycles in the sample window
  cycleConfidence: number; // confidence penalty for too few cycles
};

export type MultiSineComponentFit = {
  period: number;      // seconds
  frequency: number;   // Hz
  amplitude: number;   // y units
  phase: number;       // radians, atan2(b, a)
};

export type MultiSineFit = {
  components: MultiSineComponentFit[];
  offset: number;
  drift: number;
  fitError: number;
  confidence: number;  // R² for the combined multi-sine fit
};

function clamp(value: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, value));
}

function sampleTimes(samples: Sample[], fps: number): number[] {
  if (!(fps > 0) || !isFinite(fps)) {
    throw new Error("FPS must be positive");
  }
  const t0 = samples[0].frameIndex / fps;
  return samples.map((s) => s.frameIndex / fps - t0);
}

/**
 * Gaussian low-pass smoothing for tracked ball motion.
 *
 * The tracker can follow real short ripples riding on the ball. Those are
 * valid surface motion, but they are not the shoaling wave we want for depth.
 * This keeps long-period wave motion while strongly reducing sub-second bobs.
 */
export function lowPassSamples(
  samples: Sample[],
  fps: number,
  opts?: { sigmaSec?: number; radiusSec?: number }
): Sample[] {
  if (samples.length === 0) return [];
  if (!(fps > 0) || !isFinite(fps)) {
    throw new Error("FPS must be positive");
  }

  const sigmaSec = opts?.sigmaSec ?? 0.5;
  const radiusSec = opts?.radiusSec ?? sigmaSec * 3;
  if (!(sigmaSec > 0) || !isFinite(sigmaSec)) {
    throw new Error("Low-pass sigma must be positive");
  }
  if (!(radiusSec > 0) || !isFinite(radiusSec)) {
    throw new Error("Low-pass radius must be positive");
  }

  const times = samples.map((s) => s.frameIndex / fps);
  return samples.map((sample, idx) => {
    const centerT = times[idx];
    let weightedY = 0;
    let weightSum = 0;

    for (let j = 0; j < samples.length; j++) {
      const dt = times[j] - centerT;
      if (Math.abs(dt) > radiusSec) continue;
      const w = Math.exp(-0.5 * (dt / sigmaSec) ** 2);
      weightedY += samples[j].y * w;
      weightSum += w;
    }

    return {
      frameIndex: sample.frameIndex,
      y: weightSum > 0 ? weightedY / weightSum : sample.y,
    };
  });
}

export function bandPassSamples(
  samples: Sample[],
  fps: number,
  opts?: {
    fastSigmaSec?: number;
    fastRadiusSec?: number;
    slowSigmaSec?: number;
    slowRadiusSec?: number;
  }
): Sample[] {
  if (samples.length === 0) return [];

  const fast = lowPassSamples(samples, fps, {
    sigmaSec: opts?.fastSigmaSec ?? 0.45,
    radiusSec: opts?.fastRadiusSec ?? 1.35,
  });
  const slowTrend = lowPassSamples(fast, fps, {
    sigmaSec: opts?.slowSigmaSec ?? 2,
    radiusSec: opts?.slowRadiusSec ?? 6,
  });

  const mean =
    fast.reduce((sum, sample) => sum + sample.y, 0) / Math.max(fast.length, 1);

  return fast.map((sample, idx) => ({
    frameIndex: sample.frameIndex,
    y: sample.y - slowTrend[idx].y + mean,
  }));
}

function solveLinearSystem(M: number[][], b: number[]): number[] {
  const n = b.length;
  for (let col = 0; col < n; col++) {
    let pivot = col;
    let pivotMag = Math.abs(M[col][col]);
    for (let row = col + 1; row < n; row++) {
      const mag = Math.abs(M[row][col]);
      if (mag > pivotMag) {
        pivot = row;
        pivotMag = mag;
      }
    }
    if (pivotMag < 1e-12) {
      throw new Error("Sine fit: singular system (degenerate samples)");
    }
    if (pivot !== col) {
      const tmpRow = M[col];
      M[col] = M[pivot];
      M[pivot] = tmpRow;
      const tmpB = b[col];
      b[col] = b[pivot];
      b[pivot] = tmpB;
    }
    for (let row = col + 1; row < n; row++) {
      const factor = M[row][col] / M[col][col];
      for (let k = col; k < n; k++) M[row][k] -= factor * M[col][k];
      b[row] -= factor * b[col];
    }
  }
  const x = new Array(n).fill(0);
  for (let row = n - 1; row >= 0; row--) {
    let sum = b[row];
    for (let k = row + 1; k < n; k++) sum -= M[row][k] * x[k];
    x[row] = sum / M[row][row];
  }
  return x;
}

// Partial-pivot Gaussian elimination on a 4×4 system Mβ = b.
// M is mutated in place.
function solve4x4(M: number[][], b: number[]): number[] {
  return solveLinearSystem(M, b);
}

// Solve y(t) = C + D·t + a·sin(2πft) + b·cos(2πft) for fixed f.
// Returns { beta = [C, D, a, b], sse, sst, n }.
function solveAtFrequency(
  ts: number[],
  ys: number[],
  frequency: number
): { C: number; D: number; a: number; b: number; sse: number; sst: number } {
  const n = ts.length;
  let s1 = 0, st = 0, ss = 0, sc = 0;       // Σ 1, t, sin, cos
  let stt = 0, sts = 0, stc = 0;             // Σ t·t, t·sin, t·cos
  let sss = 0, ssc = 0, scc = 0;             // Σ sin·sin, sin·cos, cos·cos
  let sy = 0, sty = 0, ssy = 0, scy = 0;     // Σ y, t·y, sin·y, cos·y

  const omega = 2 * Math.PI * frequency;

  for (let i = 0; i < n; i++) {
    const t = ts[i];
    const y = ys[i];
    const sn = Math.sin(omega * t);
    const cs = Math.cos(omega * t);
    s1 += 1;
    st += t;
    ss += sn;
    sc += cs;
    stt += t * t;
    sts += t * sn;
    stc += t * cs;
    sss += sn * sn;
    ssc += sn * cs;
    scc += cs * cs;
    sy += y;
    sty += t * y;
    ssy += sn * y;
    scy += cs * y;
  }

  const M: number[][] = [
    [s1, st, ss, sc],
    [st, stt, sts, stc],
    [ss, sts, sss, ssc],
    [sc, stc, ssc, scc],
  ];
  const rhs = [sy, sty, ssy, scy];

  const [C, D, a, b] = solve4x4(M, rhs);

  // Residuals
  let sse = 0;
  const yMean = sy / n;
  let sst = 0;
  for (let i = 0; i < n; i++) {
    const t = ts[i];
    const yhat = C + D * t + a * Math.sin(omega * t) + b * Math.cos(omega * t);
    const r = ys[i] - yhat;
    sse += r * r;
    const dy = ys[i] - yMean;
    sst += dy * dy;
  }

  return { C, D, a, b, sse, sst };
}

function fromSolution(
  C: number,
  D: number,
  a: number,
  b: number,
  sse: number,
  sst: number,
  n: number,
  frequency: number
): SineFit {
  const amplitude = Math.sqrt(a * a + b * b);
  const period = frequency > 0 ? 1 / frequency : 0;
  const phase = Math.atan2(b, a);
  const fitError = sse / Math.max(n, 1);
  const r2 = sst > 0 ? 1 - sse / sst : 0;
  const confidence = Math.max(0, Math.min(1, r2));
  return {
    amplitude,
    period,
    frequency,
    phase,
    offset: C,
    drift: D,
    fitError,
    confidence,
  };
}

export function fitSine(
  samples: Sample[],
  fps: number,
  opts?: { minPeriodSec?: number; maxPeriodSec?: number; coarseStepSec?: number }
): SineFit {
  if (samples.length < 6) {
    throw new Error("Sine fit needs at least 6 data points");
  }

  const minPeriodSec = opts?.minPeriodSec ?? 1.5;
  const maxPeriodSec = opts?.maxPeriodSec ?? 20;
  const coarseStepSec = opts?.coarseStepSec ?? 0.1;
  if (!(minPeriodSec > 0) || !(maxPeriodSec > minPeriodSec)) {
    throw new Error("Invalid period search range");
  }
  if (!(coarseStepSec > 0)) {
    throw new Error("Period search step must be positive");
  }

  const ts = sampleTimes(samples, fps);
  const ys = samples.map((s) => s.y);

  // Coarse sweep over candidate periods, tracked by index so the
  // parabolic refinement step can read neighbors directly.
  const steps = Math.max(
    1,
    Math.ceil((maxPeriodSec - minPeriodSec) / coarseStepSec)
  );
  const sseByStep: number[] = new Array(steps + 1).fill(Infinity);
  let bestStep = 0;
  let bestSse = Infinity;

  for (let k = 0; k <= steps; k++) {
    const T = Math.min(maxPeriodSec, minPeriodSec + k * coarseStepSec);
    const f = 1 / T;
    try {
      const sol = solveAtFrequency(ts, ys, f);
      sseByStep[k] = sol.sse;
      if (sol.sse < bestSse) {
        bestSse = sol.sse;
        bestStep = k;
      }
    } catch {
      // singular at this f — skip
    }
  }

  if (!isFinite(bestSse)) {
    throw new Error("Sine fit: no valid frequency in search range");
  }

  const bestT = Math.min(maxPeriodSec, minPeriodSec + bestStep * coarseStepSec);

  // Parabolic refinement around the discrete best period (only if we
  // have valid neighbors on both sides).
  let refinedT = bestT;
  if (bestStep > 0 && bestStep < steps) {
    const sseLo = sseByStep[bestStep - 1];
    const sseHi = sseByStep[bestStep + 1];
    const denom = sseLo - 2 * bestSse + sseHi;
    if (isFinite(sseLo) && isFinite(sseHi) && denom > 1e-12) {
      const offset = clamp((0.5 * (sseLo - sseHi)) / denom, -1, 1);
      refinedT = clamp(
        bestT + offset * coarseStepSec,
        minPeriodSec,
        maxPeriodSec
      );
    }
  }

  const refinedF = 1 / refinedT;
  const refinedSol = solveAtFrequency(ts, ys, refinedF);
  return fromSolution(
    refinedSol.C,
    refinedSol.D,
    refinedSol.a,
    refinedSol.b,
    refinedSol.sse,
    refinedSol.sst,
    ts.length,
    refinedF
  );
}

export function fitSineAtFrequency(
  samples: Sample[],
  fps: number,
  frequency: number
): SineFit {
  if (samples.length < 6) {
    throw new Error("Sine fit needs at least 6 data points");
  }
  if (!(frequency > 0)) {
    throw new Error("Frequency must be positive");
  }
  const ts = sampleTimes(samples, fps);
  const ys = samples.map((s) => s.y);
  const sol = solveAtFrequency(ts, ys, frequency);
  return fromSolution(
    sol.C,
    sol.D,
    sol.a,
    sol.b,
    sol.sse,
    sol.sst,
    ts.length,
    frequency
  );
}

export type PeriodEstimationOptions = {
  minPeriodSec?: number;
  maxPeriodSec?: number;
  coarseStepSec?: number;
  maxComponents?: number;
  minAbsoluteSeparationSec?: number;
  minRelativeSeparation?: number;
  minPowerShare?: number;
  minConfidence?: number;
  fullConfidenceCycles?: number;
  cycleWindowSec?: number;
  minCycleCount?: number;
};

export function estimateDominantPeriods(
  samples: Sample[],
  fps: number,
  opts?: PeriodEstimationOptions
): SpectralComponent[] {
  if (samples.length < 6) {
    throw new Error("Period spectrum needs at least 6 data points");
  }

  const minPeriodSec = opts?.minPeriodSec ?? 3;
  const maxPeriodSec = opts?.maxPeriodSec ?? 20;
  const coarseStepSec = opts?.coarseStepSec ?? 0.1;
  const maxComponents = opts?.maxComponents ?? 3;
  const minAbsoluteSeparationSec = opts?.minAbsoluteSeparationSec ?? 0.75;
  const minRelativeSeparation = opts?.minRelativeSeparation ?? 0.15;
  const minPowerShare = opts?.minPowerShare ?? 0.08;
  const minConfidence = opts?.minConfidence ?? 0.1;
  const fullConfidenceCycles = opts?.fullConfidenceCycles ?? 5;
  const cycleWindowSec = opts?.cycleWindowSec;
  const minCycleCount = opts?.minCycleCount ?? 0;
  if (!(minPeriodSec > 0) || !(maxPeriodSec > minPeriodSec)) {
    throw new Error("Invalid period search range");
  }
  if (!(coarseStepSec > 0)) {
    throw new Error("Period search step must be positive");
  }

  const ts = sampleTimes(samples, fps);
  const ys = samples.map((s) => s.y);
  const sampleDurationSec =
    (samples[samples.length - 1].frameIndex - samples[0].frameIndex + 1) / fps;
  const steps = Math.max(
    1,
    Math.ceil((maxPeriodSec - minPeriodSec) / coarseStepSec)
  );

  const candidates: (SpectralComponent & { score: number })[] = [];
  for (let k = 0; k <= steps; k++) {
    const period = Math.min(maxPeriodSec, minPeriodSec + k * coarseStepSec);
    const frequency = 1 / period;
    try {
      const sol = solveAtFrequency(ts, ys, frequency);
      const fit = fromSolution(
        sol.C,
        sol.D,
        sol.a,
        sol.b,
        sol.sse,
        sol.sst,
        ts.length,
        frequency
      );
      const power = fit.amplitude * fit.amplitude;
      const fullCycleCount = sampleDurationSec / period;
      const windowCycleCount =
        cycleWindowSec !== undefined && cycleWindowSec > 0
          ? cycleWindowSec / period
          : fullCycleCount;
      const cycleCount = Math.min(fullCycleCount, windowCycleCount);
      if (cycleCount < minCycleCount) continue;
      const cycleConfidence = clamp(
        (cycleCount - 1.5) / Math.max(0.001, fullConfidenceCycles - 1.5),
        0,
        1
      );
      const confidence = fit.confidence * cycleConfidence;
      if (power <= 1e-12 || confidence < minConfidence) continue;
      candidates.push({
        period,
        frequency,
        amplitude: fit.amplitude,
        power,
        powerShare: 0,
        confidence,
        cycleCount,
        cycleConfidence,
        score: power * confidence * cycleConfidence,
      });
    } catch {
      // singular at this f — skip
    }
  }

  if (candidates.length === 0) {
    return [];
  }

  const peaks = candidates.filter((candidate, idx) => {
    const prev = idx > 0 ? candidates[idx - 1].score : -Infinity;
    const next =
      idx + 1 < candidates.length ? candidates[idx + 1].score : -Infinity;
    return candidate.score >= prev && candidate.score > next;
  });
  const ranked = (peaks.length > 0 ? peaks : candidates)
    .slice()
    .sort((a, b) => b.score - a.score);

  const selected: typeof ranked = [];
  for (const candidate of ranked) {
    const farEnough = selected.every((component) => {
      const minSep = Math.max(
        minAbsoluteSeparationSec,
        minRelativeSeparation * Math.min(candidate.period, component.period)
      );
      return Math.abs(candidate.period - component.period) >= minSep;
    });
    if (!farEnough) continue;
    selected.push(candidate);
    if (selected.length >= maxComponents) break;
  }

  const selectedPower = selected.reduce((sum, c) => sum + c.power, 0);
  const kept = selected
    .map(({ score, ...component }) => ({
      ...component,
      powerShare: selectedPower > 0 ? component.power / selectedPower : 0,
    }))
    .filter(
      (component, idx) => idx === 0 || component.powerShare >= minPowerShare
    );
  const keptPower = kept.reduce((sum, c) => sum + c.power, 0);
  return kept.map((component) => ({
    ...component,
    powerShare: keptPower > 0 ? component.power / keptPower : 0,
  }));
}

/**
 * Runs a separate, wider spectrum selection for display-only alternatives.
 * The selected calculation period is supplied as immutable input and is
 * excluded from the returned candidates, so this helper cannot replace it.
 */
export function estimateDiagnosticPeriodCandidates(
  samples: Sample[],
  fps: number,
  selectedPeriod: number,
  opts?: PeriodEstimationOptions,
  maxCandidates: number = 3
): SpectralComponent[] {
  if (!Number.isFinite(selectedPeriod) || selectedPeriod <= 0) return [];
  const candidateLimit = Math.max(0, Math.floor(maxCandidates));
  if (candidateLimit === 0) return [];

  const matchToleranceSec = Math.max(0.001, (opts?.coarseStepSec ?? 0.1) / 2);
  return estimateDominantPeriods(samples, fps, {
    ...opts,
    maxComponents: candidateLimit + 1,
  })
    .filter(
      (component) =>
        Math.abs(component.period - selectedPeriod) > matchToleranceSec
    )
    .slice(0, candidateLimit);
}

export function fitMultiSineAtFrequencies(
  samples: Sample[],
  fps: number,
  frequencies: number[]
): MultiSineFit {
  if (frequencies.length === 0) {
    throw new Error("Multi-sine fit needs at least one frequency");
  }
  for (const frequency of frequencies) {
    if (!(frequency > 0) || !isFinite(frequency)) {
      throw new Error("Frequencies must be positive");
    }
  }

  const paramCount = 2 + 2 * frequencies.length;
  if (samples.length < paramCount + 1) {
    throw new Error("Multi-sine fit needs more data points");
  }

  const ts = sampleTimes(samples, fps);
  const ys = samples.map((s) => s.y);
  const M: number[][] = Array.from({ length: paramCount }, () =>
    new Array(paramCount).fill(0)
  );
  const rhs = new Array(paramCount).fill(0);

  for (let i = 0; i < ts.length; i++) {
    const t = ts[i];
    const row = [1, t];
    for (const frequency of frequencies) {
      const omega = 2 * Math.PI * frequency;
      row.push(Math.sin(omega * t), Math.cos(omega * t));
    }

    for (let r = 0; r < paramCount; r++) {
      rhs[r] += row[r] * ys[i];
      for (let c = 0; c < paramCount; c++) {
        M[r][c] += row[r] * row[c];
      }
    }
  }

  const beta = solveLinearSystem(M, rhs);
  const yMean = ys.reduce((sum, y) => sum + y, 0) / ys.length;
  let sse = 0;
  let sst = 0;

  for (let i = 0; i < ts.length; i++) {
    const t = ts[i];
    let yhat = beta[0] + beta[1] * t;
    for (let j = 0; j < frequencies.length; j++) {
      const omega = 2 * Math.PI * frequencies[j];
      yhat +=
        beta[2 + 2 * j] * Math.sin(omega * t) +
        beta[3 + 2 * j] * Math.cos(omega * t);
    }
    const residual = ys[i] - yhat;
    sse += residual * residual;
    const dy = ys[i] - yMean;
    sst += dy * dy;
  }

  const components = frequencies.map((frequency, idx) => {
    const a = beta[2 + 2 * idx];
    const b = beta[3 + 2 * idx];
    return {
      period: 1 / frequency,
      frequency,
      amplitude: Math.sqrt(a * a + b * b),
      phase: Math.atan2(b, a),
    };
  });

  const r2 = sst > 0 ? 1 - sse / sst : 0;
  return {
    components,
    offset: beta[0],
    drift: beta[1],
    fitError: sse / Math.max(ys.length, 1),
    confidence: Math.max(0, Math.min(1, r2)),
  };
}

/**
 * Convert pixel amplitude to real amplitude using ball calibration.
 */
export function pixelToReal(
  pixelAmplitude: number,
  ballPixelDiameter: number,
  ballRealDiameter: number
): number {
  const scale = ballRealDiameter / ballPixelDiameter;
  return pixelAmplitude * scale;
}
