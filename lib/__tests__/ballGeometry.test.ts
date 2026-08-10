import { reconstructBallWorldPosition } from "../ballGeometry";

describe("spherical ball reconstruction", () => {
  test("recovers range from the sphere's angular radius", () => {
    const focalPx = 1200;
    const physicalDiameterM = 0.2;
    const trueRangeM = 10;
    const angularRadius = Math.asin(
      physicalDiameterM / 2 / trueRangeM
    );
    const pixelDiameter = 2 * focalPx * Math.tan(angularRadius);
    const point = reconstructBallWorldPosition({
      xPx: 960,
      yPx: 540,
      pixelDiameter,
      focalPx,
      principalX: 960,
      principalY: 540,
      physicalDiameterM,
    });

    expect(point.rangeM).toBeCloseTo(trueRangeM, 8);
    expect(point.horizontalDistanceM).toBeCloseTo(trueRangeM, 8);
    expect(point.verticalDownM).toBeCloseTo(0, 8);
  });

  test("uses pitch and roll to recover gravity-aligned vertical position", () => {
    const point = reconstructBallWorldPosition({
      xPx: 1000,
      yPx: 600,
      pixelDiameter: 24,
      focalPx: 1200,
      principalX: 960,
      principalY: 540,
      physicalDiameterM: 0.2,
      rollRad: (10 * Math.PI) / 180,
      pitchDownRad: (20 * Math.PI) / 180,
    });

    expect(point.horizontalDistanceM).toBeGreaterThan(0);
    expect(point.verticalDownM).toBeGreaterThan(0);
    expect(
      point.horizontalDistanceM ** 2 + point.verticalDownM ** 2
    ).toBeCloseTo(point.rangeM ** 2, 8);
  });

  test("uses independent x and y focal lengths from camera intrinsics", () => {
    const focalXPx = 1200;
    const focalYPx = 900;
    const effectiveFocalPx = Math.sqrt(focalXPx * focalYPx);
    const physicalDiameterM = 0.2;
    const trueRangeM = 8;
    const angularRadius = Math.asin(
      physicalDiameterM / 2 / trueRangeM
    );
    const point = reconstructBallWorldPosition({
      xPx: 600,
      yPx: 450,
      pixelDiameter:
        2 * effectiveFocalPx * Math.tan(angularRadius),
      focalPx: focalXPx,
      focalYPx,
      principalX: 600,
      principalY: 450,
      physicalDiameterM,
    });

    expect(point.rangeM).toBeCloseTo(trueRangeM, 8);
  });
});
