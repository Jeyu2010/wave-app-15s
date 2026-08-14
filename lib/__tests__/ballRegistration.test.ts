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
