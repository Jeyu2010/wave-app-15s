import fs from "node:fs";
import vm from "node:vm";

type ImageDataLike = {
  width: number;
  height: number;
  data: Uint8ClampedArray;
};

type WaterSample = {
  regionId: string;
  brightness: number;
  saturation: number;
  hueShift: number;
  rn: number;
  gn: number;
  bn: number;
  contrast: number;
  usableFraction: number;
  baselineLuminance: number;
  chromaDistance: number;
  chromaStable: boolean;
};

type WaterApi = {
  seed(ballId: number, x: number, y: number, pixelDiameter: number): void;
  clearRoi(ballId: number): void;
  roi(ballId: number): {
    left: number;
    top: number;
    size: number;
    cells: { id: string; left: number; top: number; width: number; height: number }[];
  };
  measure(
    image: ImageDataLike,
    ballId: number,
    ballX: number,
    ballY: number,
    ballDiameter: number
  ): WaterSample[];
};

const FRAME_W = 1000;
const FRAME_H = 700;
const ANCHOR_X = 500;
const ANCHOR_Y = 350;
const BALL_D = 30;

function loadWaterApi(): WaterApi {
  const source = fs.readFileSync("lib/visionEngine.ts", "utf8");
  const start = source.indexOf("<script>") + "<script>".length;
  const end = source.indexOf("</script>", start);
  const script = source.slice(start, end).replace(/\$\{[\s\S]*?\}/g, "10");
  const blankContext = () => ({
    getImageData: () => ({
      width: 1,
      height: 1,
      data: new Uint8ClampedArray(4),
    }),
    drawImage: () => undefined,
  });
  const context = {
    document: { getElementById: () => ({ getContext: blankContext }) },
    window: {
      addEventListener: () => undefined,
      ReactNativeWebView: { postMessage: () => undefined },
    },
  } as Record<string, unknown>;
  vm.createContext(context);
  vm.runInContext(
    `${script}
globalThis.__water = {
  seed: function(ballId, x, y, pixelDiameter) {
    sectionAnchors[ballId] = {
      sectionIndex: 0, pixelDiameter: pixelDiameter,
      centerX: x, centerY: y, profile: null
    };
    delete waterRegions[ballId];
  },
  clearRoi: function(ballId) { delete waterRegions[ballId]; },
  roi: function(ballId) { return waterRegions[ballId]; },
  measure: function(image, ballId, ballX, ballY, ballDiameter) {
    return measureWaterCells(image, ballId, ballX, ballY, ballDiameter);
  }
};`,
    context
  );
  return context.__water as WaterApi;
}

/** Flat water of a chosen colour, optionally with a ball drawn on it. */
function waterFrame(options?: {
  color?: [number, number, number];
  brightnessDelta?: number;
  ball?: { x: number; y: number; diameter: number };
  glareRow?: number;
}): ImageDataLike {
  const [r, g, b] = options?.color ?? [60, 90, 70];
  const delta = options?.brightnessDelta ?? 0;
  const data = new Uint8ClampedArray(FRAME_W * FRAME_H * 4);
  for (let y = 0; y < FRAME_H; y++) {
    for (let x = 0; x < FRAME_W; x++) {
      const index = (y * FRAME_W + x) * 4;
      let red = r + delta;
      let green = g + delta;
      let blue = b + delta;
      if (options?.glareRow !== undefined && y === options.glareRow) {
        red = 250;
        green = 250;
        blue = 250;
      }
      if (
        options?.ball &&
        Math.hypot(x - options.ball.x, y - options.ball.y) <=
          options.ball.diameter / 2
      ) {
        red = 240;
        green = 40;
        blue = 40;
      }
      data[index] = red;
      data[index + 1] = green;
      data[index + 2] = blue;
      data[index + 3] = 255;
    }
  }
  return { width: FRAME_W, height: FRAME_H, data };
}

function seeded(): WaterApi {
  const api = loadWaterApi();
  api.seed(1, ANCHOR_X, ANCHOR_Y, BALL_D);
  api.measure(waterFrame(), 1, ANCHOR_X, ANCHOR_Y, BALL_D);
  return api;
}

describe("water ROI geometry", () => {
  test("is a square one fifth of the frame wide, centred on P2", () => {
    const api = loadWaterApi();
    api.seed(1, ANCHOR_X, ANCHOR_Y, BALL_D);
    api.measure(waterFrame(), 1, ANCHOR_X, ANCHOR_Y, BALL_D);
    const roi = api.roi(1);

    expect(roi.size).toBe(FRAME_W / 5);
    expect(roi.left + roi.size / 2).toBeCloseTo(ANCHOR_X, 0);
    expect(roi.top + roi.size / 2).toBeCloseTo(ANCHOR_Y, 0);
  });

  test("splits into a 2x2 grid that tiles the ROI", () => {
    const roi = seeded().roi(1);
    expect(roi.cells).toHaveLength(4);
    expect(roi.cells.map((cell) => cell.id).sort()).toEqual([
      "r0c0",
      "r0c1",
      "r1c0",
      "r1c1",
    ]);
    for (const cell of roi.cells) {
      expect(cell.width).toBe(roi.size / 2);
      expect(cell.height).toBe(roi.size / 2);
      expect(cell.left).toBeGreaterThanOrEqual(roi.left);
      expect(cell.top).toBeGreaterThanOrEqual(roi.top);
      expect(cell.left + cell.width).toBeLessThanOrEqual(roi.left + roi.size);
      expect(cell.top + cell.height).toBeLessThanOrEqual(roi.top + roi.size);
    }
  });

  test("stays inside the frame when P2 sits near an edge", () => {
    const api = loadWaterApi();
    api.seed(1, 12, 8, BALL_D);
    api.measure(waterFrame(), 1, 12, 8, BALL_D);
    const roi = api.roi(1);
    expect(roi.left).toBeGreaterThanOrEqual(0);
    expect(roi.top).toBeGreaterThanOrEqual(0);
    expect(roi.left + roi.size).toBeLessThanOrEqual(FRAME_W);
    expect(roi.top + roi.size).toBeLessThanOrEqual(FRAME_H);
  });

  test("does not follow the tracked ball once the section has started", () => {
    const api = seeded();
    const before = api.roi(1);
    api.measure(
      waterFrame({ ball: { x: 560, y: 400, diameter: BALL_D } }),
      1,
      560,
      400,
      BALL_D
    );
    const after = api.roi(1);
    expect(after.left).toBe(before.left);
    expect(after.top).toBe(before.top);
  });
});

describe("water cell measurement", () => {
  test("reports all four cells on clean water", () => {
    const samples = seeded().measure(waterFrame(), 1, ANCHOR_X, ANCHOR_Y, BALL_D);
    expect(samples).toHaveLength(4);
    for (const sample of samples) {
      expect(sample.usableFraction).toBeGreaterThan(0.5);
      expect(sample.chromaStable).toBe(true);
    }
  });

  test("baselines on the anchor frame and reports change against it", () => {
    const api = seeded();
    const flat = api.measure(waterFrame(), 1, ANCHOR_X, ANCHOR_Y, BALL_D);
    for (const sample of flat) expect(sample.brightness).toBeCloseTo(0, 6);

    const brighter = api.measure(
      waterFrame({ brightnessDelta: 20 }),
      1,
      ANCHOR_X,
      ANCHOR_Y,
      BALL_D
    );
    for (const sample of brighter) {
      expect(sample.brightness).toBeGreaterThan(0.1);
      // Baseline itself must not drift with the new frame.
      expect(sample.baselineLuminance).toBeCloseTo(flat[0].baselineLuminance, 6);
    }
  });

  test("works on water that is not blue", () => {
    for (const color of [
      [40, 90, 150],
      [60, 110, 70],
      [120, 120, 120],
      [110, 85, 55],
      [18, 20, 24],
    ] as [number, number, number][]) {
      const api = loadWaterApi();
      api.seed(1, ANCHOR_X, ANCHOR_Y, BALL_D);
      api.measure(waterFrame({ color }), 1, ANCHOR_X, ANCHOR_Y, BALL_D);
      const samples = api.measure(
        waterFrame({ color, brightnessDelta: 15 }),
        1,
        ANCHOR_X,
        ANCHOR_Y,
        BALL_D
      );
      expect(samples).toHaveLength(4);
      for (const sample of samples) {
        expect(sample.brightness).toBeGreaterThan(0);
      }
    }
  });

  test("masks the ball so its colour never enters the water series", () => {
    const api = seeded();
    const withoutBall = api.measure(
      waterFrame(),
      1,
      ANCHOR_X,
      ANCHOR_Y,
      BALL_D
    );
    const withBall = api.measure(
      waterFrame({ ball: { x: ANCHOR_X, y: ANCHOR_Y, diameter: BALL_D } }),
      1,
      ANCHOR_X,
      ANCHOR_Y,
      BALL_D
    );
    expect(withBall).toHaveLength(4);
    for (let idx = 0; idx < withBall.length; idx++) {
      // A bright red ball would lift brightness hard if it leaked in.
      expect(withBall[idx].brightness).toBeCloseTo(
        withoutBall[idx].brightness,
        6
      );
      expect(withBall[idx].chromaDistance).toBeCloseTo(0, 6);
    }
  });

  test("masks the ball wherever it drifts inside the fixed ROI", () => {
    const api = seeded();
    const offsetX = ANCHOR_X + 60;
    const offsetY = ANCHOR_Y + 40;
    const samples = api.measure(
      waterFrame({ ball: { x: offsetX, y: offsetY, diameter: BALL_D } }),
      1,
      offsetX,
      offsetY,
      BALL_D
    );
    for (const sample of samples) {
      expect(sample.chromaDistance).toBeCloseTo(0, 6);
    }
  });

  test("flags a cell whose colour has drifted off its baseline", () => {
    const api = seeded();
    const samples = api.measure(
      waterFrame({ color: [150, 60, 40] }),
      1,
      ANCHOR_X,
      ANCHOR_Y,
      BALL_D
    );
    for (const sample of samples) {
      expect(sample.chromaDistance).toBeGreaterThan(0.12);
      expect(sample.chromaStable).toBe(false);
    }
  });

  test("rejects blown-out specular rows without rejecting the cell", () => {
    const api = seeded();
    const samples = api.measure(
      waterFrame({ glareRow: ANCHOR_Y + 20 }),
      1,
      ANCHOR_X,
      ANCHOR_Y,
      BALL_D
    );
    const lower = samples.filter((sample) => sample.regionId.startsWith("r1"));
    expect(lower.length).toBeGreaterThan(0);
    for (const sample of lower) {
      expect(sample.usableFraction).toBeLessThan(1);
      // Glare removed, so the measured brightness stays on the baseline.
      expect(sample.brightness).toBeCloseTo(0, 6);
    }
  });

  test("a new section rebuilds the ROI around the new anchor", () => {
    const api = seeded();
    const first = api.roi(1);
    api.seed(1, 300, 200, 44);
    api.measure(waterFrame(), 1, 300, 200, 44);
    const second = api.roi(1);
    expect(second.left).not.toBe(first.left);
    expect(second.left + second.size / 2).toBeCloseTo(300, 0);
    expect(second.top + second.size / 2).toBeCloseTo(200, 0);
  });
});

describe("water appearance channels", () => {
  test("every cell reports all six channels each frame", () => {
    for (const sample of seeded().measure(
      waterFrame(),
      1,
      ANCHOR_X,
      ANCHOR_Y,
      BALL_D
    )) {
      for (const channel of [
        "brightness",
        "saturation",
        "hueShift",
        "rn",
        "gn",
        "bn",
      ] as const) {
        expect(Number.isFinite(sample[channel])).toBe(true);
      }
    }
  });

  test("normalized rgb sums to one, so it tracks colour not brightness", () => {
    for (const sample of seeded().measure(
      waterFrame(),
      1,
      ANCHOR_X,
      ANCHOR_Y,
      BALL_D
    )) {
      expect(sample.rn + sample.gn + sample.bn).toBeCloseTo(1, 6);
    }
  });

  test("a brightness change alone leaves the colour channels alone", () => {
    const api = seeded();
    const flat = api.measure(waterFrame(), 1, ANCHOR_X, ANCHOR_Y, BALL_D);
    const brighter = api.measure(
      waterFrame({ brightnessDelta: 25 }),
      1,
      ANCHOR_X,
      ANCHOR_Y,
      BALL_D
    );
    for (let idx = 0; idx < brighter.length; idx++) {
      expect(brighter[idx].brightness).toBeGreaterThan(0.1);
      // Adding the same amount to r, g and b barely moves chromaticity.
      expect(brighter[idx].rn).toBeCloseTo(flat[idx].rn, 1);
      expect(Math.abs(brighter[idx].hueShift)).toBeLessThan(20);
    }
  });

  test("hue is reported as a signed shift, never jumping at the wrap", () => {
    const api = seeded();
    api.measure(waterFrame({ color: [40, 90, 150] }), 1, ANCHOR_X, ANCHOR_Y, BALL_D);
    for (const sample of api.measure(
      waterFrame({ color: [150, 60, 40] }),
      1,
      ANCHOR_X,
      ANCHOR_Y,
      BALL_D
    )) {
      expect(sample.hueShift).toBeGreaterThan(-180);
      expect(sample.hueShift).toBeLessThanOrEqual(180);
    }
  });

  test("a colour swing shows up in saturation and hue, not just brightness", () => {
    const api = seeded();
    api.measure(waterFrame({ color: [70, 90, 80] }), 1, ANCHOR_X, ANCHOR_Y, BALL_D);
    const swung = api.measure(
      waterFrame({ color: [40, 120, 70] }),
      1,
      ANCHOR_X,
      ANCHOR_Y,
      BALL_D
    );
    expect(swung.length).toBeGreaterThan(0);
    expect(
      swung.some((sample) => Math.abs(sample.hueShift) > 2)
    ).toBe(true);
    expect(swung.some((sample) => sample.saturation > 0)).toBe(true);
  });
});
