import {
  buildCircling2Selection,
  circling2AnchorPlan,
  parseCircling2Selections,
  scaleSelectionToFrame,
  selectionForSection,
  type Circling2Selection,
} from "../circling2";
import {
  ballCircleViewportTransform,
  viewportPointToImagePoint,
} from "../ballRegistration";
import type { ColorProfile } from "../ballDetector";

const PROFILE: ColorProfile = {
  hueHist: new Array(36).fill(1 / 36),
  satRange: [20, 90],
  valRange: [30, 95],
  huePeak: 105,
};

const VIDEO_WIDTH = 1080;
const VIDEO_HEIGHT = 1920;

describe("Circling2 anchor plan", () => {
  test("offers one anchor per complete section, in order", () => {
    expect(circling2AnchorPlan(150_000).map((a) => a.anchorTimeSec)).toEqual([
      5, 35, 65, 95, 125,
    ]);
    expect(circling2AnchorPlan(30_000).map((a) => a.anchorTimeSec)).toEqual([5]);
    expect(circling2AnchorPlan(60_000).map((a) => a.anchorTimeSec)).toEqual([
      5, 35,
    ]);
    expect(circling2AnchorPlan(90_000).map((a) => a.anchorTimeSec)).toEqual([
      5, 35, 65,
    ]);
  });

  test("never offers an anchor for a section that was cut short", () => {
    expect(circling2AnchorPlan(29_999)).toEqual([]);
    expect(circling2AnchorPlan(59_999).map((a) => a.anchorTimeSec)).toEqual([5]);
    expect(circling2AnchorPlan(149_999).map((a) => a.anchorTimeSec)).toEqual([
      5, 35, 65, 95,
    ]);
    expect(circling2AnchorPlan(0)).toEqual([]);
    expect(circling2AnchorPlan(NaN)).toEqual([]);
  });

  test("numbers sections from zero so they line up with analysis windows", () => {
    expect(circling2AnchorPlan(150_000).map((a) => a.sectionIndex)).toEqual([
      0, 1, 2, 3, 4,
    ]);
  });
});

describe("Circling2 selection storage", () => {
  const anchor = { sectionIndex: 1, anchorTimeSec: 35 };

  test("stores P2 and PXD2 in recorded-video pixels", () => {
    const selection = buildCircling2Selection(
      anchor,
      { x: 540, y: 960, radius: 27 },
      VIDEO_WIDTH,
      VIDEO_HEIGHT,
      PROFILE
    );

    expect(selection.centerX).toBe(540);
    expect(selection.centerY).toBe(960);
    expect(selection.pixelDiameter).toBe(54);
    expect(selection.frameWidth).toBe(VIDEO_WIDTH);
    expect(selection.frameHeight).toBe(VIDEO_HEIGHT);
    expect(selection.normalizedCenterX).toBeCloseTo(0.5, 10);
    expect(selection.normalizedCenterY).toBeCloseTo(0.5, 10);
    expect(selection.normalizedDiameter).toBeCloseTo(54 / VIDEO_WIDTH, 10);
    expect(selection.sectionIndex).toBe(1);
    expect(selection.anchorTimeSec).toBe(35);
  });

  test("carries the section's appearance profile alongside the geometry", () => {
    const selection = buildCircling2Selection(
      anchor,
      { x: 100, y: 200, radius: 12 },
      VIDEO_WIDTH,
      VIDEO_HEIGHT,
      PROFILE
    );
    expect(selection.profile).toBe(PROFILE);
  });
});

describe("Circling2 display zoom", () => {
  /**
   * Walks the real editor path: place the ball at a known video pixel, work
   * out where it appears on screen at a given zoom, tap exactly there, and map
   * back. Whatever the zoom, storage must land on the same video pixel.
   */
  function selectionAtZoom(zoom: number): Circling2Selection {
    const ballX = 712.5;
    const ballY = 1341.25;
    const ballRadius = 31;
    const viewportWidth = 360;
    const viewportHeight = 420;
    const transform = ballCircleViewportTransform(
      VIDEO_WIDTH,
      VIDEO_HEIGHT,
      viewportWidth,
      viewportHeight,
      zoom,
      ballX,
      ballY
    );
    const tapped = viewportPointToImagePoint(
      transform.left + ballX * transform.scale,
      transform.top + ballY * transform.scale,
      transform,
      VIDEO_WIDTH,
      VIDEO_HEIGHT
    );
    if (!tapped) throw new Error(`Ball fell outside the viewport at ${zoom}x`);
    return buildCircling2Selection(
      { sectionIndex: 0, anchorTimeSec: 5 },
      { x: tapped.x, y: tapped.y, radius: ballRadius },
      VIDEO_WIDTH,
      VIDEO_HEIGHT,
      PROFILE
    );
  }

  test("zooming the view never changes the stored P2 or PXD2", () => {
    const unzoomed = selectionAtZoom(1);
    for (const zoom of [1.5, 2, 4, 7, 10]) {
      const zoomed = selectionAtZoom(zoom);
      expect(zoomed.centerX).toBeCloseTo(unzoomed.centerX, 6);
      expect(zoomed.centerY).toBeCloseTo(unzoomed.centerY, 6);
      expect(zoomed.pixelDiameter).toBeCloseTo(unzoomed.pixelDiameter, 10);
      expect(zoomed.normalizedCenterX).toBeCloseTo(
        unzoomed.normalizedCenterX,
        6
      );
    }
    expect(unzoomed.centerX).toBeCloseTo(712.5, 6);
    expect(unzoomed.centerY).toBeCloseTo(1341.25, 6);
  });
});

describe("Circling2 to analysis-frame conversion", () => {
  const selection = buildCircling2Selection(
    { sectionIndex: 0, anchorTimeSec: 5 },
    { x: 270, y: 480, radius: 20 },
    VIDEO_WIDTH,
    VIDEO_HEIGHT,
    PROFILE
  );

  test("is the identity when analysis frames match the anchor frame", () => {
    const placement = scaleSelectionToFrame(
      selection,
      VIDEO_WIDTH,
      VIDEO_HEIGHT
    );
    expect(placement.x).toBeCloseTo(270, 6);
    expect(placement.y).toBeCloseTo(480, 6);
    expect(placement.pixelDiameter).toBeCloseTo(40, 6);
  });

  test("rescales when analysis frames decode at a different resolution", () => {
    const placement = scaleSelectionToFrame(
      selection,
      VIDEO_WIDTH / 2,
      VIDEO_HEIGHT / 2
    );
    expect(placement.x).toBeCloseTo(135, 6);
    expect(placement.y).toBeCloseTo(240, 6);
    expect(placement.pixelDiameter).toBeCloseTo(20, 6);
  });

  test("survives a zero or missing frame size instead of returning NaN", () => {
    const placement = scaleSelectionToFrame(selection, 0, 0);
    expect(Number.isFinite(placement.x)).toBe(true);
    expect(Number.isFinite(placement.y)).toBe(true);
    expect(Number.isFinite(placement.pixelDiameter)).toBe(true);
  });
});

describe("Circling2 route payload", () => {
  const valid = buildCircling2Selection(
    { sectionIndex: 2, anchorTimeSec: 65 },
    { x: 10, y: 20, radius: 5 },
    VIDEO_WIDTH,
    VIDEO_HEIGHT,
    PROFILE
  );
  const other = buildCircling2Selection(
    { sectionIndex: 0, anchorTimeSec: 5 },
    { x: 30, y: 40, radius: 6 },
    VIDEO_WIDTH,
    VIDEO_HEIGHT,
    PROFILE
  );

  test("round-trips through JSON and sorts by section", () => {
    const parsed = parseCircling2Selections(
      JSON.parse(JSON.stringify([valid, other]))
    );
    expect(parsed.map((item) => item.sectionIndex)).toEqual([0, 2]);
    expect(parsed[1].pixelDiameter).toBe(10);
    expect(parsed[1].profile.huePeak).toBe(105);
  });

  test("drops entries that are missing geometry or a profile", () => {
    expect(
      parseCircling2Selections([
        { ...valid, pixelDiameter: 0 },
        { ...valid, profile: undefined },
        { ...valid, centerX: NaN },
        null,
        "nope",
      ])
    ).toEqual([]);
    expect(parseCircling2Selections(undefined)).toEqual([]);
  });

  test("finds the selection governing a section", () => {
    const parsed = parseCircling2Selections([valid, other]);
    expect(selectionForSection(parsed, 2)?.anchorTimeSec).toBe(65);
    expect(selectionForSection(parsed, 1)).toBeUndefined();
  });
});
