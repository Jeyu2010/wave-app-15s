import {
  filterCleanStationaryFrames,
  WorldTrackingFrame,
} from "../trackingQuality";

function frame(timeSec: number, overrides: Partial<WorldTrackingFrame> = {}) {
  return {
    timeSec,
    x: 400,
    y: 300 + 4 * Math.sin((2 * Math.PI * timeSec) / 5),
    pixelDiameter: 30,
    verticalM: 0.2 * Math.sin((2 * Math.PI * timeSec) / 5),
    horizontalDistanceM: 20,
    lateralM: 0,
    relativeRangeUncertainty: 0.02,
    circularity: 0.8,
    circleResidualPx: 0.5,
    ...overrides,
  };
}

describe("clean partial reference filtering", () => {
  test("removes an initial throw but keeps the later stationary partial hold", () => {
    const frames = Array.from({ length: 600 }, (_, index) => {
      const timeSec = index / 20;
      if (timeSec < 3) {
        return frame(timeSec, {
          x: 100 + timeSec * 180,
          horizontalDistanceM: 35 - timeSec * 5,
        });
      }
      return frame(timeSec);
    });
    const result = filterCleanStationaryFrames(frames);

    expect(result.rejectedFrames).toBeGreaterThan(0);
    expect(result.frames[0].timeSec).toBeGreaterThan(2.5);
    expect(result.frames.at(-1)!.timeSec - result.frames[0].timeSec).toBeGreaterThan(20);
  });

  test("does not require a full hold or a one-metre reference movement", () => {
    const partial = Array.from({ length: 420 }, (_, index) =>
      frame(5 + index / 20, {
        horizontalDistanceM: 73.4,
        lateralM: 12.7,
      })
    );
    const result = filterCleanStationaryFrames(partial);

    expect(result.frames).toHaveLength(partial.length);
    expect(result.frames.at(-1)!.timeSec - result.frames[0].timeSec).toBeGreaterThan(20);
  });

  test("rejects splash-like circle uncertainty without rejecting the hold", () => {
    const frames = Array.from({ length: 200 }, (_, index) =>
      frame(index / 20, index === 80 ? { relativeRangeUncertainty: 0.5 } : {})
    );
    const result = filterCleanStationaryFrames(frames);

    expect(result.frames).toHaveLength(199);
    expect(result.frames.some((item) => item.timeSec === 4)).toBe(false);
  });
});
