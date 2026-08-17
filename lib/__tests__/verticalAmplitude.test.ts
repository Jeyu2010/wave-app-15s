import {
  MIN_PITCH_COSINE,
  metresPerPixel,
  opticalDepthM,
  pixelAmplitudeToMetres,
  verticalImageSignal,
} from "../verticalAmplitude";
import { reconstructBallWorldPosition } from "../ballGeometry";
import { fitSine, type Sample } from "../signalAnalysis";

const FOCAL_PX = 1600;
const PRINCIPAL_X = 540;
const PRINCIPAL_Y = 960;
const BALL_DIAMETER_M = 0.22;

/**
 * Forward model: a ball bobbing along world-vertical in front of a camera
 * rolled and pitched by known angles, projected through a pinhole. This is
 * deliberately independent of the inverse code under test.
 */
function projectBall(
  rollRad: number,
  pitchDownRad: number,
  rangeM: number,
  verticalOffsetM: number
): { xPx: number; yPx: number; pixelDiameter: number } {
  // Camera axes: x right, y down, z forward. World up expressed in them.
  const up = [
    Math.sin(rollRad) * Math.cos(pitchDownRad),
    -Math.cos(rollRad) * Math.cos(pitchDownRad),
    -Math.sin(pitchDownRad),
  ];
  // Rest position straight down the optical axis, then displaced vertically.
  const x = up[0] * verticalOffsetM;
  const y = up[1] * verticalOffsetM;
  const z = rangeM + up[2] * verticalOffsetM;
  return {
    xPx: PRINCIPAL_X + (FOCAL_PX * x) / z,
    yPx: PRINCIPAL_Y + (FOCAL_PX * y) / z,
    pixelDiameter: (FOCAL_PX * BALL_DIAMETER_M) / z,
  };
}

function recoverAmplitude(
  rollRad: number,
  pitchDownRad: number,
  rangeM: number,
  trueAmplitudeM: number,
  periodSec = 5
): number {
  const samples: Sample[] = [];
  const fps = 20;
  for (let frameIndex = 0; frameIndex < 20 * fps; frameIndex++) {
    const timeSec = frameIndex / fps;
    const offset =
      trueAmplitudeM * Math.sin((2 * Math.PI * timeSec) / periodSec);
    const projected = projectBall(rollRad, pitchDownRad, rangeM, offset);
    samples.push({
      frameIndex,
      timeSec,
      y: verticalImageSignal(projected.xPx, projected.yPx, rollRad),
    });
  }
  const fit = fitSine(samples, fps, { minPeriodSec: 3, maxPeriodSec: 8 });

  // Scale comes from the anchor's fixed apparent size, exactly as a section does.
  const anchor = projectBall(rollRad, pitchDownRad, rangeM, 0);
  const world = reconstructBallWorldPosition({
    xPx: anchor.xPx,
    yPx: anchor.yPx,
    pixelDiameter: anchor.pixelDiameter,
    focalPx: FOCAL_PX,
    principalX: PRINCIPAL_X,
    principalY: PRINCIPAL_Y,
    physicalDiameterM: BALL_DIAMETER_M,
    rollRad,
    pitchDownRad,
  });
  const depth = opticalDepthM(
    world.rangeM,
    anchor.xPx,
    anchor.yPx,
    PRINCIPAL_X,
    PRINCIPAL_Y,
    FOCAL_PX,
    FOCAL_PX
  );
  return pixelAmplitudeToMetres(
    fit.amplitude,
    metresPerPixel(depth, FOCAL_PX),
    pitchDownRad
  );
}

const deg = (d: number) => (d * Math.PI) / 180;

describe("vertical image projection", () => {
  test("is plain -y when the phone is upright", () => {
    expect(verticalImageSignal(100, 40, 0)).toBeCloseTo(-40, 10);
    expect(verticalImageSignal(100, 90, 0)).toBeCloseTo(-90, 10);
  });

  test("follows the roll angle", () => {
    // Rolled 90°, gravity now runs along image +x, so vertical motion shows
    // up in x rather than y.
    expect(verticalImageSignal(60, 10, deg(90))).toBeCloseTo(60, 6);
    expect(verticalImageSignal(0, 10, deg(180))).toBeCloseTo(10, 6);
  });

  test("moves one pixel per pixel of vertical image motion", () => {
    for (const roll of [0, deg(12), deg(-35), deg(90)]) {
      const a = verticalImageSignal(500, 500, roll);
      const b = verticalImageSignal(
        500 + 7 * Math.sin(roll),
        500 - 7 * Math.cos(roll),
        roll
      );
      expect(b - a).toBeCloseTo(7, 6);
    }
  });
});

describe("pixel amplitude to metres", () => {
  test("recovers the true amplitude with the camera upright", () => {
    expect(recoverAmplitude(0, 0, 12, 0.35)).toBeCloseTo(0.35, 2);
  });

  test("recovers it across realistic roll and pitch angles", () => {
    const cases: [number, number][] = [
      [deg(0), deg(10)],
      [deg(8), deg(25)],
      [deg(-15), deg(35)],
      [deg(90), deg(20)],
    ];
    for (const [roll, pitch] of cases) {
      const recovered = recoverAmplitude(roll, pitch, 14, 0.4);
      expect(recovered).toBeGreaterThan(0.4 * 0.94);
      expect(recovered).toBeLessThan(0.4 * 1.06);
    }
  });

  test("recovers it across a range of distances", () => {
    for (const rangeM of [6, 12, 25, 40]) {
      expect(recoverAmplitude(deg(5), deg(20), rangeM, 0.3)).toBeCloseTo(
        0.3,
        1
      );
    }
  });

  test("divides by cos(pitch) rather than multiplying", () => {
    const upright = pixelAmplitudeToMetres(100, 0.001, 0);
    const tilted = pixelAmplitudeToMetres(100, 0.001, deg(40));
    // Tilting foreshortens the image motion, so the same pixel amplitude must
    // mean a larger real amplitude.
    expect(tilted).toBeGreaterThan(upright);
    expect(tilted).toBeCloseTo(0.1 / Math.cos(deg(40)), 6);
  });

  test("clamps an extreme downward tilt instead of exploding", () => {
    const nearlyOverhead = pixelAmplitudeToMetres(100, 0.001, deg(89));
    expect(Number.isFinite(nearlyOverhead)).toBe(true);
    expect(nearlyOverhead).toBeCloseTo(0.1 / MIN_PITCH_COSINE, 6);
  });
});

describe("cross-section amplitude ratio", () => {
  /**
   * The depth solver consumes As/At, so what has to survive the fixed-scale
   * conversion is the ratio between sections at different ranges. A ball at
   * 10 m subtends twice the pixels of one at 20 m and swings twice as far in
   * the image, and the per-section metres-per-pixel has to cancel that out
   * exactly or every depth comes out wrong.
   */
  test("equal physical amplitudes at different ranges compare equal", () => {
    const roll = deg(7);
    const pitch = deg(22);
    const near = recoverAmplitude(roll, pitch, 10, 0.45);
    const far = recoverAmplitude(roll, pitch, 24, 0.45);
    expect(near / far).toBeGreaterThan(0.95);
    expect(near / far).toBeLessThan(1.05);
  });

  test("a genuine shoaling ratio is preserved across ranges", () => {
    const roll = deg(-4);
    const pitch = deg(18);
    const reference = recoverAmplitude(roll, pitch, 22, 0.5);
    const shoaled = recoverAmplitude(roll, pitch, 11, 0.35);
    // True ratio 0.7; the conversion must not smuggle the range into it.
    expect(shoaled / reference).toBeGreaterThan(0.7 * 0.95);
    expect(shoaled / reference).toBeLessThan(0.7 * 1.05);
  });
});

describe("fixed-scale reconstruction trap", () => {
  /**
   * Guards the reason this module exists: feeding the section's fixed PXD2
   * into the per-frame world reconstruction and reading verticalDownM pins the
   * range, hides the range change vertical motion causes, and understates the
   * amplitude by cos²(pitch).
   */
  test("substituting fixed PXD2 into the world reconstruction loses cos^2(pitch)", () => {
    const roll = deg(6);
    const pitch = deg(35);
    const rangeM = 15;
    const amplitudeM = 0.4;
    const anchor = projectBall(roll, pitch, rangeM, 0);

    const verticalAt = (offsetM: number) => {
      const projected = projectBall(roll, pitch, rangeM, offsetM);
      return reconstructBallWorldPosition({
        xPx: projected.xPx,
        yPx: projected.yPx,
        // The trap: the section's fixed anchor diameter, not this frame's.
        pixelDiameter: anchor.pixelDiameter,
        focalPx: FOCAL_PX,
        principalX: PRINCIPAL_X,
        principalY: PRINCIPAL_Y,
        physicalDiameterM: BALL_DIAMETER_M,
        rollRad: roll,
        pitchDownRad: pitch,
      }).verticalDownM;
    };

    const swing =
      Math.abs(verticalAt(amplitudeM) - verticalAt(-amplitudeM)) / 2;
    const expectedIfWrong = amplitudeM * Math.cos(pitch) ** 2;
    expect(swing).toBeGreaterThan(expectedIfWrong * 0.97);
    expect(swing).toBeLessThan(expectedIfWrong * 1.03);
    // ...whereas this module gets it right.
    expect(recoverAmplitude(roll, pitch, rangeM, amplitudeM)).toBeCloseTo(
      amplitudeM,
      2
    );
  });
});
