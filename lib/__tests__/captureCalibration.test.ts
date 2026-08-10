import {
  cameraIntrinsicsAt,
  parseCaptureSidecar,
  synchronizedOrientationAt,
} from "../captureCalibration";

describe("native capture calibration", () => {
  test("parses valid samples while dropping malformed optional entries", () => {
    const parsed = parseCaptureSidecar({
      timingSource: "capture-host-clock",
      intrinsicSource: "sample-buffer-matrix",
      distortionCorrected: true,
      calibration: [
        { timeSec: 0, width: 1920, height: 1080, fx: 1400, fy: 1390, cx: 960, cy: 540 },
        { timeSec: "bad" },
      ],
      motion: [
        { timeSec: 0, gravityX: 0, gravityY: -1, gravityZ: 0 },
        null,
      ],
    });
    expect(parsed.calibration).toHaveLength(1);
    expect(parsed.motion).toHaveLength(1);
    expect(parsed.timingSource).toBe("capture-host-clock");
    expect(parsed.distortionCorrected).toBe(true);
  });

  test("scales direct and portrait-rotated intrinsic matrices", () => {
    const sample = [
      { timeSec: 0, width: 1920, height: 1080, fx: 1600, fy: 1500, cx: 950, cy: 530 },
    ];
    expect(cameraIntrinsicsAt(sample, 0, 960, 540)).toEqual({
      fx: 800,
      fy: 750,
      cx: 475,
      cy: 265,
    });
    expect(cameraIntrinsicsAt(sample, 0, 540, 960)).toEqual({
      fx: 750,
      fy: 800,
      cx: 275,
      cy: 475,
    });
  });

  test("interpolates synchronized gravity before deriving orientation", () => {
    const orientation = synchronizedOrientationAt(
      [
        { timeSec: 0, gravityX: 0, gravityY: -1, gravityZ: 0 },
        { timeSec: 2, gravityX: 0, gravityY: 0, gravityZ: -1 },
      ],
      1
    );
    expect(orientation.roll).toBeCloseTo(0, 8);
    expect(orientation.pitchDown).toBeCloseTo(Math.PI / 4, 8);
  });

  test("uses the back-camera axis signs for roll", () => {
    const rollRad = Math.PI / 6;
    const orientation = synchronizedOrientationAt(
      [
        {
          timeSec: 0,
          gravityX: Math.sin(rollRad),
          gravityY: -Math.cos(rollRad),
          gravityZ: 0,
        },
      ],
      0
    );
    expect(orientation.roll).toBeCloseTo(-rollRad, 8);
    expect(orientation.pitchDown).toBeCloseTo(0, 8);
  });
});
