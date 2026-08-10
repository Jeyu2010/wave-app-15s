import {
  applyZoomToFocalLength,
  normalizedZoomForFactor,
  selectableMaximumZoomFactor,
  zoomFactorForNormalized,
} from "../zoomCalibration";

describe("iPhone zoom calibration", () => {
  test("round-trips actual zoom through Expo's logarithmic normalized value", () => {
    const maximumZoomFactor = 15;
    const normalized = normalizedZoomForFactor(2, maximumZoomFactor);

    expect(zoomFactorForNormalized(normalized, maximumZoomFactor)).toBeCloseTo(
      2,
      10
    );
  });

  test("caps measurement zoom at two times", () => {
    expect(selectableMaximumZoomFactor(15)).toBe(2);
    expect(selectableMaximumZoomFactor(1.5)).toBe(1.5);
    expect(selectableMaximumZoomFactor(NaN)).toBe(1);
  });

  test("scales focal pixels by the real zoom factor", () => {
    expect(applyZoomToFocalLength(1600, 1)).toBe(1600);
    expect(applyZoomToFocalLength(1600, 2)).toBe(3200);
    expect(applyZoomToFocalLength(1600, NaN)).toBe(1600);
  });
});
