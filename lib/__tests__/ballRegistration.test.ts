import {
  BALL_CIRCLE_NUDGE_DISPLAY_PX,
  BALL_CIRCLE_RESIZE_DISPLAY_PX,
  MAX_BALL_CIRCLE_ZOOM,
  MIN_BALL_CIRCLE_ZOOM,
  ballCircleViewportTransform,
  clampBallCircle,
  clampBallCircleZoom,
  createInitialBallCircle,
  moveBallCircle,
  parseBallDiameterMeters,
  resizeBallCircle,
  stepBallCircleZoom,
  viewportPointToImagePoint,
  MAX_BALL_DIAMETER_PX,
  setBallCircleRadius,
  ballEdgeFitLevel,
  ballFillZoom,
} from "../ballRegistration";

describe("ball registration circle", () => {
  test("uses fine two-point movement and radius adjustments", () => {
    expect(BALL_CIRCLE_NUDGE_DISPLAY_PX).toBe(2);
    expect(BALL_CIRCLE_RESIZE_DISPLAY_PX).toBe(2);
  });

  test("zooms in and back out without going below the fitted view", () => {
    expect(clampBallCircleZoom(0)).toBe(1);
    expect(clampBallCircleZoom(7)).toBe(7);
    expect(clampBallCircleZoom(12)).toBe(MAX_BALL_CIRCLE_ZOOM);

    const zoomedIn = stepBallCircleZoom(MIN_BALL_CIRCLE_ZOOM, 1);
    expect(zoomedIn).toBe(2);
    expect(stepBallCircleZoom(zoomedIn, -1)).toBe(MIN_BALL_CIRCLE_ZOOM);
    expect(stepBallCircleZoom(MIN_BALL_CIRCLE_ZOOM, -1)).toBe(
      MIN_BALL_CIRCLE_ZOOM
    );
    expect(stepBallCircleZoom(MAX_BALL_CIRCLE_ZOOM, 1)).toBe(
      MAX_BALL_CIRCLE_ZOOM
    );
  });

  test("round-trips original image coordinates at ten-times zoom", () => {
    const transform = ballCircleViewportTransform(
      1920,
      1080,
      390,
      340,
      10,
      1320,
      610
    );
    const originalPoint = { x: 1364.25, y: 588.75 };
    const viewportPoint = {
      x: transform.left + originalPoint.x * transform.scale,
      y: transform.top + originalPoint.y * transform.scale,
    };

    expect(
      viewportPointToImagePoint(
        viewportPoint.x,
        viewportPoint.y,
        transform,
        1920,
        1080
      )
    ).toEqual(originalPoint);
    expect(transform.scale).toBeCloseTo((390 / 1920) * 10, 10);
  });

  test("starts with a visible centered circle", () => {
    expect(createInitialBallCircle(1000, 800)).toEqual({
      x: 500,
      y: 400,
      radius: 144,
    });
  });

  test("moves in display coordinates and remains inside the photo", () => {
    const moved = moveBallCircle(
      { x: 500, y: 400, radius: 100 },
      50,
      -25,
      0.5,
      1000,
      800
    );
    expect(moved).toEqual({ x: 600, y: 350, radius: 100 });
    expect(
      clampBallCircle({ x: -20, y: 900, radius: 100 }, 1000, 800)
    ).toEqual({ x: 100, y: 700, radius: 100 });
  });

  test.each([0.25, 2])(
    "keeps button movement and resizing at two visible points at scale %s",
    (scale) => {
      const selection = { x: 500, y: 400, radius: 100 };
      const moved = moveBallCircle(
        selection,
        BALL_CIRCLE_NUDGE_DISPLAY_PX,
        0,
        scale,
        1000,
        800
      );
      const resized = resizeBallCircle(
        selection,
        BALL_CIRCLE_RESIZE_DISPLAY_PX,
        scale,
        1000,
        800
      );

      expect((moved.x - selection.x) * scale).toBeCloseTo(2);
      expect((resized.radius - selection.radius) * scale).toBeCloseTo(2);
    }
  );

  test("resizes without crossing the image edge", () => {
    expect(
      resizeBallCircle(
        { x: 200, y: 300, radius: 80 },
        100,
        0.5,
        1000,
        800
      )
    ).toEqual({ x: 200, y: 300, radius: 200 });
  });
});

describe("ball diameter input", () => {
  test.each([
    ["0.22", 0.22],
    ["0,22", 0.22],
    [" 0,22 ", 0.22],
  ])("parses %s from an iPhone decimal keyboard", (input, expected) => {
    expect(parseBallDiameterMeters(input)).toBe(expected);
  });

  test.each(["", "0", "-0.2", "abc", "0.2.3", "0,2,3"])(
    "rejects invalid diameter %s",
    (input) => {
      expect(parseBallDiameterMeters(input)).toBeUndefined();
    }
  );
});

describe("absolute size slider", () => {
  const IMAGE_W = 1080;
  const IMAGE_H = 1920;
  const centre = { x: 540, y: 960, radius: 40 };

  test("the knob position names the diameter directly", () => {
    // Half way along a 0-3000 track means a 1500 px ball, subject to the
    // circle still fitting inside the image.
    // 0 is covered separately: it clamps up to the smallest usable circle.
    for (const [fraction, diameter] of [
      [0.02, 60],
      [0.1, 300],
      [0.25, 750],
    ] as [number, number][]) {
      const wanted = fraction * MAX_BALL_DIAMETER_PX;
      expect(wanted).toBeCloseTo(diameter, 6);
      const next = setBallCircleRadius(
        centre,
        wanted / 2,
        IMAGE_W,
        IMAGE_H
      );
      expect(next.radius * 2).toBeCloseTo(diameter, 6);
    }
  });

  test("is absolute, not cumulative", () => {
    // Setting the same value twice must not double it, which is what made the
    // previous relative control drift.
    const once = setBallCircleRadius(centre, 150, IMAGE_W, IMAGE_H);
    const twice = setBallCircleRadius(once, 150, IMAGE_W, IMAGE_H);
    expect(twice.radius).toBe(once.radius);
  });

  test("the far left end gives the smallest usable circle, not zero", () => {
    const next = setBallCircleRadius(centre, 0, IMAGE_W, IMAGE_H);
    expect(next.radius).toBeGreaterThan(0);
    expect(next.radius).toBeLessThanOrEqual(3);
  });

  test("clamps to what actually fits in the image", () => {
    const next = setBallCircleRadius(
      centre,
      MAX_BALL_DIAMETER_PX / 2,
      IMAGE_W,
      IMAGE_H
    );
    // Centred in a 1080-wide frame, the circle cannot exceed 540 px radius.
    expect(next.radius).toBe(540);
    expect(next.x).toBe(centre.x);
    expect(next.y).toBe(centre.y);
  });

  test("respects a centre near the edge", () => {
    const nearEdge = { x: 60, y: 960, radius: 20 };
    const next = setBallCircleRadius(nearEdge, 400, IMAGE_W, IMAGE_H);
    expect(next.radius).toBe(60);
  });

  test("ignores a non-finite request instead of corrupting the circle", () => {
    expect(setBallCircleRadius(centre, NaN, IMAGE_W, IMAGE_H).radius).toBe(40);
  });
});

describe("Circling2 edge-fit helpers", () => {
  test("bands the edge-fit meter into good, fair and poor", () => {
    expect(ballEdgeFitLevel(0.95)).toBe("good");
    expect(ballEdgeFitLevel(0.8)).toBe("good");
    expect(ballEdgeFitLevel(0.6)).toBe("fair");
    expect(ballEdgeFitLevel(0.2)).toBe("poor");
    expect(ballEdgeFitLevel(NaN)).toBe("poor");
  });

  test("zooms a far ball in until it fills about half the viewer", () => {
    // 1080x1920 frame in a 366x420 viewer: fitted scale 420/1920.
    const zoom = ballFillZoom(7, 1080, 1920, 366, 420);
    expect(Number.isInteger(zoom)).toBe(true);
    expect(zoom).toBe(MAX_BALL_CIRCLE_ZOOM);
    const near = ballFillZoom(150, 1080, 1920, 366, 420);
    const onScreenDiameter = 2 * 150 * (420 / 1920) * near;
    expect(onScreenDiameter).toBeLessThanOrEqual(0.5 * 366 + 1e-9);
    expect(onScreenDiameter * ((near + 1) / near)).toBeGreaterThan(0.5 * 366);
  });

  test("never zooms out below the fitted view", () => {
    expect(ballFillZoom(2000, 1080, 1920, 366, 420)).toBe(MIN_BALL_CIRCLE_ZOOM);
    expect(ballFillZoom(0, 1080, 1920, 366, 420)).toBe(MIN_BALL_CIRCLE_ZOOM);
  });
});
