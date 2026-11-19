import fs from "node:fs";
import vm from "node:vm";

type ImageDataLike = {
  width: number;
  height: number;
  data: Uint8ClampedArray;
};

type Detection = {
  x: number;
  y: number;
  pixelDiameter: number;
  confidence: number;
  visibleFraction?: number;
} | null;

type TrackerApi = {
  buildProfile(
    image: ImageDataLike,
    x: number,
    y: number,
    radius: number,
    sensitivity: "low" | "med" | "high",
    averageWholeCircle?: boolean
  ): Record<string, unknown> | null;
  setFrame(image: ImageDataLike): void;
  seed(
    ballId: number,
    x: number,
    y: number,
    pixelDiameter: number,
    profile: Record<string, unknown>,
    sectionIndex?: number
  ): void;
  detect(ballId: number, width: number, height: number): Detection;
  lastCenter(ballId: number): { x: number; y: number } | null;
  anchor(ballId: number): Record<string, unknown> | undefined;
  reset(): void;
};

const FRAME_W = 400;
const FRAME_H = 300;

/**
 * Runs the real engine script with a canvas stub whose `drawImage` performs
 * the same crop the browser would, so the ROI search is exercised for real.
 */
function loadTracker(): TrackerApi {
  const source = fs.readFileSync("lib/visionEngine.ts", "utf8");
  const start = source.indexOf("<script>") + "<script>".length;
  const end = source.indexOf("</script>", start);
  const script = source.slice(start, end).replace(/\$\{[\s\S]*?\}/g, "10");

  const canvases: Record<string, any> = {};
  function makeCanvas(id: string) {
    const canvas: any = { id, width: 1, height: 1, pixels: null };
    canvas.getContext = () => ({
      getImageData(x: number, y: number, w: number, h: number) {
        const out = new Uint8ClampedArray(w * h * 4);
        const source = canvas.pixels;
        if (source) {
          for (let row = 0; row < h; row++) {
            for (let col = 0; col < w; col++) {
              const from = ((y + row) * source.width + (x + col)) * 4;
              const to = (row * w + col) * 4;
              out[to] = source.data[from];
              out[to + 1] = source.data[from + 1];
              out[to + 2] = source.data[from + 2];
              out[to + 3] = 255;
            }
          }
        }
        return { width: w, height: h, data: out };
      },
      drawImage(
        from: any,
        sx: number,
        sy: number,
        sw: number,
        sh: number
      ) {
        const src = from.pixels;
        const data = new Uint8ClampedArray(sw * sh * 4);
        for (let row = 0; row < sh; row++) {
          for (let col = 0; col < sw; col++) {
            const fromIndex = ((sy + row) * src.width + (sx + col)) * 4;
            const toIndex = (row * sw + col) * 4;
            data[toIndex] = src.data[fromIndex];
            data[toIndex + 1] = src.data[fromIndex + 1];
            data[toIndex + 2] = src.data[fromIndex + 2];
            data[toIndex + 3] = 255;
          }
        }
        canvas.pixels = { width: sw, height: sh, data };
      },
    });
    canvases[id] = canvas;
    return canvas;
  }

  const context = {
    document: { getElementById: (id: string) => canvases[id] ?? makeCanvas(id) },
    window: {
      addEventListener: () => undefined,
      ReactNativeWebView: { postMessage: () => undefined },
    },
  } as Record<string, unknown>;
  vm.createContext(context);
  vm.runInContext(
    `${script}
globalThis.__tracker = {
  buildProfile: buildProfile,
  setFrame: function(image) {
    mainCanvas.width = image.width;
    mainCanvas.height = image.height;
    mainCanvas.pixels = image;
  },
  seed: function(ballId, x, y, pixelDiameter, profile, sectionIndex) {
    sectionAnchors[ballId] = {
      sectionIndex: sectionIndex || 0,
      pixelDiameter: pixelDiameter,
      centerX: x,
      centerY: y,
      profile: profile
    };
    lastDetections[ballId] = {
      x: x, y: y, pixelDiameter: pixelDiameter,
      confidence: 0.8, frameIndex: 0, timeSec: 0, misses: 0
    };
  },
  detect: function(ballId, width, height) {
    return detectBall(null, ballId, width, height, 1, 0.05);
  },
  lastCenter: function(ballId) {
    const previous = lastDetections[ballId];
    return previous ? { x: previous.x, y: previous.y } : null;
  },
  anchor: function(ballId) { return sectionAnchors[ballId]; },
  reset: function() { lastDetections = {}; sectionAnchors = {}; }
};`,
    context
  );
  return context.__tracker as TrackerApi;
}

/** Water background with one flat-coloured ball drawn on it. */
function frameWithBall(
  ballX: number,
  ballY: number,
  ballDiameter: number,
  ballColor: [number, number, number] = [235, 80, 40],
  extra?: {
    x: number;
    y: number;
    diameter: number;
    color: [number, number, number];
  }
): ImageDataLike {
  const data = new Uint8ClampedArray(FRAME_W * FRAME_H * 4);
  for (let y = 0; y < FRAME_H; y++) {
    for (let x = 0; x < FRAME_W; x++) {
      const index = (y * FRAME_W + x) * 4;
      // Mildly textured blue-grey water so the background profile is not flat.
      const ripple = ((x * 7 + y * 13) % 11) - 5;
      let red = 46 + ripple;
      let green = 72 + ripple;
      let blue = 104 + ripple;
      if (
        extra &&
        Math.hypot(x - extra.x, y - extra.y) <= extra.diameter / 2
      ) {
        [red, green, blue] = extra.color;
      }
      if (Math.hypot(x - ballX, y - ballY) <= ballDiameter / 2) {
        [red, green, blue] = ballColor;
      }
      data[index] = red;
      data[index + 1] = green;
      data[index + 2] = blue;
      data[index + 3] = 255;
    }
  }
  return { width: FRAME_W, height: FRAME_H, data };
}

/**
 * The same frame with water drawn over part of the ball: everything past a
 * straight waterline, `covered` of the diameter in from the side `direction`
 * points to.
 */
function coveredBall(
  ballX: number,
  ballY: number,
  ballDiameter: number,
  covered: number,
  direction: [number, number]
): ImageDataLike {
  const image = frameWithBall(ballX, ballY, ballDiameter);
  const length = Math.hypot(direction[0], direction[1]);
  const ux = direction[0] / length;
  const uy = direction[1] / length;
  const waterline = ballDiameter / 2 - covered * ballDiameter;
  for (let y = 0; y < FRAME_H; y++) {
    for (let x = 0; x < FRAME_W; x++) {
      if (Math.hypot(x - ballX, y - ballY) > ballDiameter / 2) continue;
      if ((x - ballX) * ux + (y - ballY) * uy < waterline) continue;
      const index = (y * FRAME_W + x) * 4;
      const ripple = ((x * 7 + y * 13) % 11) - 5;
      image.data[index] = 46 + ripple;
      image.data[index + 1] = 72 + ripple;
      image.data[index + 2] = 104 + ripple;
    }
  }
  return image;
}

const PXD2 = 24;

function seededTracker(): TrackerApi {
  const tracker = loadTracker();
  const anchorFrame = frameWithBall(200, 150, PXD2);
  const profile = tracker.buildProfile(
    anchorFrame,
    200,
    150,
    PXD2 / 2,
    "med",
    true
  );
  if (!profile) throw new Error("anchor profile failed");
  tracker.setFrame(anchorFrame);
  tracker.seed(1, 200, 150, PXD2, profile, 0);
  return tracker;
}

describe("section-anchored tracking", () => {
  test("finds the ball inside the primary search region", () => {
    const tracker = seededTracker();
    tracker.setFrame(frameWithBall(214, 162, PXD2));
    const detection = tracker.detect(1, FRAME_W, FRAME_H);

    expect(detection).not.toBeNull();
    expect(detection!.x).toBeCloseTo(214, -1);
    expect(detection!.y).toBeCloseTo(162, -1);
    expect(detection!.pixelDiameter).toBeGreaterThan(PXD2 * 0.6);
    expect(detection!.pixelDiameter).toBeLessThan(PXD2 * 1.6);
  });

  test("chains the search from the last valid centre, not from P2", () => {
    const tracker = seededTracker();
    // Three hops, each within 3*PXD2 of the previous centre but the last one
    // far outside 3*PXD2 of the original anchor at (200, 150).
    for (const [x, y] of [
      [250, 150],
      [300, 150],
      [350, 150],
    ]) {
      tracker.setFrame(frameWithBall(x, y, PXD2));
      const detection = tracker.detect(1, FRAME_W, FRAME_H);
      expect(detection).not.toBeNull();
      expect(detection!.x).toBeCloseTo(x, -1);
    }
    expect(tracker.lastCenter(1)!.x).toBeGreaterThan(340);
  });

  test("keeps the last valid centre when a frame is discarded", () => {
    const tracker = seededTracker();
    tracker.setFrame(frameWithBall(224, 150, PXD2));
    expect(tracker.detect(1, FRAME_W, FRAME_H)).not.toBeNull();
    const before = tracker.lastCenter(1)!;

    // Ball gone entirely: the frame must be discarded, not guessed at.
    tracker.setFrame(frameWithBall(-500, -500, PXD2));
    expect(tracker.detect(1, FRAME_W, FRAME_H)).toBeNull();

    const after = tracker.lastCenter(1)!;
    expect(after.x).toBeCloseTo(before.x, 5);
    expect(after.y).toBeCloseTo(before.y, 5);
  });

  test("keeps an oversized same-coloured patch instead of discarding it", () => {
    // Size is evidence, not a gate: with nothing better in the wider search,
    // a ball merged with same-coloured glare is still reported.
    const tracker = seededTracker();
    tracker.setFrame(frameWithBall(210, 150, PXD2 * 3.2));
    const detection = tracker.detect(1, FRAME_W, FRAME_H);
    expect(detection).not.toBeNull();
    expect(detection!.x).toBeCloseTo(210, -1);
    expect(detection!.pixelDiameter).toBeGreaterThan(PXD2 * 2);
  });

  test.each([
    ["from below", [0, 1], 0.5],
    ["from the side", [1, 0], 0.65],
    ["diagonally", [-1, 1], 0.8],
    ["from above", [0, -1], 0.35],
  ] as [string, [number, number], number][])(
    "keeps a ball covered %s, centred where the whole ball is",
    (_name, direction, covered) => {
      const tracker = seededTracker();
      tracker.setFrame(coveredBall(212, 156, PXD2, covered, direction));
      const detection = tracker.detect(1, FRAME_W, FRAME_H);
      expect(detection).not.toBeNull();
      // The visible part's own centre is up to 5 px off at these covers.
      expect(Math.hypot(detection!.x - 212, detection!.y - 156)).toBeLessThan(1);
      expect(detection!.visibleFraction).toBeLessThan(0.92);
    }
  );

  test("a whole ball that drifted farther keeps its own centre", () => {
    const tracker = seededTracker();
    tracker.setFrame(frameWithBall(212, 156, PXD2 * 0.85));
    const detection = tracker.detect(1, FRAME_W, FRAME_H);
    expect(detection).not.toBeNull();
    expect(Math.hypot(detection!.x - 212, detection!.y - 156)).toBeLessThan(1);
  });

  test("ignores an obviously different colour at the same place", () => {
    const tracker = seededTracker();
    tracker.setFrame(frameWithBall(205, 150, PXD2, [40, 210, 90]));
    expect(tracker.detect(1, FRAME_W, FRAME_H)).toBeNull();
  });

  test("widens the search when nothing acceptable is nearby", () => {
    const tracker = seededTracker();
    // 3.4 * PXD2 away: outside the primary radius, inside the expanded one.
    const farX = 200 + Math.round(3.4 * PXD2);
    tracker.setFrame(frameWithBall(farX, 150, PXD2));
    const detection = tracker.detect(1, FRAME_W, FRAME_H);

    expect(detection).not.toBeNull();
    expect(detection!.x).toBeCloseTo(farX, -1);
  });

  test("widening finds another candidate without enlarging a small one", () => {
    const tracker = seededTracker();
    // An undersized speck sits close by; the real ball is further out.
    const farX = 200 + Math.round(3.4 * PXD2);
    tracker.setFrame(
      frameWithBall(farX, 150, PXD2, [235, 80, 40], {
        x: 212,
        y: 150,
        diameter: PXD2 * 0.25,
        color: [235, 80, 40],
      })
    );
    const detection = tracker.detect(1, FRAME_W, FRAME_H);

    expect(detection).not.toBeNull();
    // The speck must not have been inflated to pass the gate.
    expect(detection!.x).toBeGreaterThan(260);
    expect(detection!.pixelDiameter).toBeGreaterThan(PXD2 * 0.5);
  });

  test("does not detect anything before a section anchor is installed", () => {
    const tracker = loadTracker();
    tracker.setFrame(frameWithBall(200, 150, PXD2));
    expect(tracker.detect(1, FRAME_W, FRAME_H)).toBeNull();
  });

  test("a new section replaces PXD2, P2 and the appearance profile", () => {
    const tracker = seededTracker();
    tracker.setFrame(frameWithBall(210, 150, PXD2));
    expect(tracker.detect(1, FRAME_W, FRAME_H)).not.toBeNull();

    const nextDiameter = 40;
    const nextFrame = frameWithBall(90, 220, nextDiameter, [250, 240, 60]);
    const nextProfile = tracker.buildProfile(
      nextFrame,
      90,
      220,
      nextDiameter / 2,
      "med",
      true
    )!;
    tracker.seed(1, 90, 220, nextDiameter, nextProfile, 1);

    const anchor = tracker.anchor(1)!;
    expect(anchor.pixelDiameter).toBe(nextDiameter);
    expect(anchor.centerX).toBe(90);
    expect(anchor.centerY).toBe(220);
    expect(anchor.sectionIndex).toBe(1);
    expect(anchor.profile).toBe(nextProfile);

    tracker.setFrame(frameWithBall(104, 232, nextDiameter, [250, 240, 60]));
    const detection = tracker.detect(1, FRAME_W, FRAME_H);
    expect(detection).not.toBeNull();
    expect(detection!.x).toBeCloseTo(104, -1);
    expect(detection!.pixelDiameter).toBeGreaterThan(nextDiameter * 0.6);
  });
});
