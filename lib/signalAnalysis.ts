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

type Sample = { frameIndex: number; y: number };

// Partial-pivot Gaussian elimination on a 4×4 system Mβ = b.
// M is mutated in place.
function solve4x4(M: number[][], b: number[]): number[] {
  const n = 4;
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
  const x = [0, 0, 0, 0];
  for (let row = n - 1; row >= 0; row--) {
    let sum = b[row];
    for (let k = row + 1; k < n; k++) sum -= M[row][k] * x[k];
    x[row] = sum / M[row][row];
  }
  return x;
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

  const ts = samples.map((s) => s.frameIndex / fps);
  const ys = samples.map((s) => s.y);

  // Coarse sweep over candidate periods, tracked by index so the
  // parabolic refinement step can read neighbors directly.
  const steps = Math.max(
    1,
    Math.round((maxPeriodSec - minPeriodSec) / coarseStepSec)
  );
  const sseByStep: number[] = new Array(steps + 1).fill(Infinity);
  let bestStep = 0;
  let bestSse = Infinity;

  for (let k = 0; k <= steps; k++) {
    const T = minPeriodSec + k * coarseStepSec;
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

  const bestT = minPeriodSec + bestStep * coarseStepSec;

  // Parabolic refinement around the discrete best period (only if we
  // have valid neighbors on both sides).
  let refinedT = bestT;
  if (bestStep > 0 && bestStep < steps) {
    const sseLo = sseByStep[bestStep - 1];
    const sseHi = sseByStep[bestStep + 1];
    const denom = sseLo - 2 * bestSse + sseHi;
    if (isFinite(sseLo) && isFinite(sseHi) && denom > 1e-12) {
      const offset = (0.5 * (sseLo - sseHi)) / denom;
      refinedT = bestT + offset * coarseStepSec;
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
  const ts = samples.map((s) => s.frameIndex / fps);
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
