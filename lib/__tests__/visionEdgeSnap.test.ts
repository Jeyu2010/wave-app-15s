import fs from "node:fs";
import vm from "node:vm";

type ImageDataLike = {
  width: number;
  height: number;
  data: Uint8ClampedArray;
};

type Snapped = { x: number; y: number; radius: number; support: number };
type EdgeFit = { drawnFit: number; snapped: Snapped | null };

type EdgeApi = {
  fitBallEdge(image: ImageDataLike, x: number, y: number, radius: number): EdgeFit;
  post(message: Record<string, unknown>): void;
  setFrame(image: ImageDataLike): void;
  posted: Record<string, unknown>[];
};

/**
 * Runs the real engine script. The main canvas serves `getImageData` crops
 * of whatever frame the test set, as the browser canvas would.
 */
function loadEngine(): EdgeApi {
  const source = fs.readFileSync("lib/visionEngine.ts", "utf8");
  const start = source.indexOf("<script>") + "<script>".length;
  const end = source.indexOf("</script>", start);
  const script = source.slice(start, end).replace(/\$\{[\s\S]*?\}/g, "10");

  const posted: Record<string, unknown>[] = [];
  let handler: ((event: { data: string }) => void) | undefined;
  const canvases: Record<string, any> = {};
  function makeCanvas(id: string) {
    const canvas: any = { id, width: 1, height: 1, pixels: null };
    canvas.getContext = () => ({
      getImageData(x: number, y: number, w: number, h: number) {
        const out = new Uint8ClampedArray(w * h * 4);
        const frame = canvas.pixels as ImageDataLike | null;
        if (frame) {
          for (let row = 0; row < h; row++) {
            for (let col = 0; col < w; col++) {
              const from = ((y + row) * frame.width + (x + col)) * 4;
              const to = (row * w + col) * 4;
              out[to] = frame.data[from];
              out[to + 1] = frame.data[from + 1];
              out[to + 2] = frame.data[from + 2];
              out[to + 3] = 255;
            }
          }
        }
        return { width: w, height: h, data: out };
      },
      drawImage: () => undefined,
    });
    canvases[id] = canvas;
    return canvas;
  }
  const context = {
    document: {
      getElementById: (id: string) => canvases[id] ?? makeCanvas(id),
    },
    window: {
      addEventListener: (type: string, listener: typeof handler) => {
        if (type === "message") handler = listener;
      },
      ReactNativeWebView: {
        postMessage: (payload: string) => posted.push(JSON.parse(payload)),
      },
    },
  } as Record<string, unknown>;
  vm.createContext(context);
  vm.runInContext(
    `${script}
globalThis.__edge = {
  fitBallEdge: fitBallEdge,
  setFrame: function(image) {
    mainCanvas.width = image.width;
    mainCanvas.height = image.height;
    mainCanvas.pixels = image;
  }
};`,
    context
  );
  const api = context.__edge as Omit<EdgeApi, "post" | "posted">;
  return {
    ...api,
    posted,
    post: (message) => handler!({ data: JSON.stringify(message) }),
  };
}

const W = 240;
const H = 200;

type BallSpec = {
  x: number;
  y: number;
  radius: number;
  /** Brightness at the top and bottom of the ball, for sun-from-above shading. */
  shading?: [number, number];
  highlight?: boolean;
  /** Water drawn over the ball below this image row. */
  waterlineY?: number;
};

/** Deterministic noise in [-1, 1]. */
function noise(x: number, y: number, seed: number): number {
  const value = Math.sin(x * 12.9898 + y * 78.233 + seed * 37.719) * 43758.5453;
  return 2 * (value - Math.floor(value)) - 1;
}

function water(x: number, y: number): [number, number, number] {
  const ripple = 6 * Math.sin(x * 0.31 + y * 0.17) + 4 * noise(x, y, 1);
  return [46 + ripple, 74 + ripple, 108 + ripple];
}

/**
 * A camera-like frame: the ball's outline is area-sampled (4×4 per pixel),
 * then the whole frame is blurred like a lens and given sensor noise, so the
 * true edge sits between pixels and is a soft ramp, not a step.
 */
function renderFrame(ball: BallSpec | null): ImageDataLike {
  const rgb = new Float32Array(W * H * 3);
  const sub = 4;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let sy = 0; sy < sub; sy++) {
        for (let sx = 0; sx < sub; sx++) {
          const px = x + (sx + 0.5) / sub;
          const py = y + (sy + 0.5) / sub;
          let color = water(px, py);
          if (
            ball &&
            Math.hypot(px - ball.x, py - ball.y) <= ball.radius &&
            !(ball.waterlineY !== undefined && py > ball.waterlineY)
          ) {
            const [top, bottom] = ball.shading ?? [1, 1];
            const along = (py - (ball.y - ball.radius)) / (2 * ball.radius);
            const light = top + (bottom - top) * along;
            color = [235 * light, 92 * light, 38 * light];
            if (
              ball.highlight &&
              Math.hypot(
                px - (ball.x - 0.3 * ball.radius),
                py - (ball.y - 0.4 * ball.radius)
              ) <
                0.18 * ball.radius
            ) {
              color = [252, 236, 220];
            }
          }
          r += color[0];
          g += color[1];
          b += color[2];
        }
      }
      const index = (y * W + x) * 3;
      rgb[index] = r / (sub * sub);
      rgb[index + 1] = g / (sub * sub);
      rgb[index + 2] = b / (sub * sub);
    }
  }

  // Separable Gaussian lens blur, sigma 0.8 px.
  const sigma = 0.8;
  const taps = [-2, -1, 0, 1, 2].map((d) => Math.exp((-d * d) / (2 * sigma * sigma)));
  const tapSum = taps.reduce((a, b) => a + b, 0);
  const pass = (from: Float32Array, horizontal: boolean) => {
    const to = new Float32Array(from.length);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        for (let c = 0; c < 3; c++) {
          let sum = 0;
          for (let t = 0; t < 5; t++) {
            const sx = Math.min(W - 1, Math.max(0, horizontal ? x + t - 2 : x));
            const sy = Math.min(H - 1, Math.max(0, horizontal ? y : y + t - 2));
            sum += taps[t] * from[(sy * W + sx) * 3 + c];
          }
          to[(y * W + x) * 3 + c] = sum / tapSum;
        }
      }
    }
    return to;
  };
  const blurred = pass(pass(rgb, true), false);

  const data = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i++) {
    const x = i % W;
    const y = Math.floor(i / W);
    for (let c = 0; c < 3; c++) {
      data[i * 4 + c] = blurred[i * 3 + c] + 5 * noise(x, y, 2 + c);
    }
    data[i * 4 + 3] = 255;
  }
  return { width: W, height: H, data };
}

describe("Circling2 edge snap", () => {
  const engine = loadEngine();

  test.each([
    ["far ball (14 px)", { x: 100.3, y: 80.6, radius: 7 }, { x: 102, y: 79, radius: 10 }],
    ["far ball drawn too small", { x: 100.3, y: 80.6, radius: 7 }, { x: 99.5, y: 81.5, radius: 5 }],
    ["near ball (40 px)", { x: 120.7, y: 100.2, radius: 20 }, { x: 117, y: 103, radius: 15 }],
    ["near ball drawn too big", { x: 120.7, y: 100.2, radius: 20 }, { x: 122, y: 99, radius: 27 }],
  ])("snaps a %s onto its real edge", (_name, truth, drawn) => {
    const frame = renderFrame(truth);
    const fit = engine.fitBallEdge(frame, drawn.x, drawn.y, drawn.radius);
    expect(fit.snapped).not.toBeNull();
    const snapped = fit.snapped!;
    // A 0.2 px radius error on a 7 px ball is a 3% scale error; the drawn
    // circles here are 30-40% off.
    expect(Math.abs(snapped.radius - truth.radius)).toBeLessThan(0.2);
    expect(Math.hypot(snapped.x - truth.x, snapped.y - truth.y)).toBeLessThan(0.25);
    expect(snapped.support).toBeGreaterThan(0.9);
    // The drawn circle is far off, so little of it is on the edge ...
    expect(fit.drawnFit).toBeLessThan(0.35);
    // ... while the snapped one scores near full marks.
    const again = engine.fitBallEdge(frame, snapped.x, snapped.y, snapped.radius);
    expect(again.drawnFit).toBeGreaterThan(0.85);
  });

  test("ignores sun shading and a glare spot on the ball", () => {
    const truth = {
      x: 110.4,
      y: 95.8,
      radius: 18,
      shading: [1.1, 0.65] as [number, number],
      highlight: true,
    };
    const fit = engine.fitBallEdge(renderFrame(truth), 112, 94, 14);
    expect(fit.snapped).not.toBeNull();
    expect(Math.abs(fit.snapped!.radius - truth.radius)).toBeLessThan(0.3);
    expect(
      Math.hypot(fit.snapped!.x - truth.x, fit.snapped!.y - truth.y)
    ).toBeLessThan(0.3);
  });

  test("fits the uncovered outline when a wave hides the bottom of the ball", () => {
    // The bottom quarter of the diameter is under water.
    const truth = { x: 120.2, y: 100.5, radius: 20, waterlineY: 100.5 + 10 };
    const fit = engine.fitBallEdge(renderFrame(truth), 121, 99, 22);
    expect(fit.snapped).not.toBeNull();
    expect(Math.abs(fit.snapped!.radius - truth.radius)).toBeLessThan(0.4);
    expect(
      Math.hypot(fit.snapped!.x - truth.x, fit.snapped!.y - truth.y)
    ).toBeLessThan(0.4);
    // The waterline rays don't back the circle, so support shows the cover.
    expect(fit.snapped!.support).toBeLessThan(0.9);
  });

  test("offers no snap when there is no ball under the circle", () => {
    const fit = engine.fitBallEdge(renderFrame(null), 120, 100, 12);
    expect(fit.snapped).toBeNull();
    expect(fit.drawnFit).toBeLessThan(0.2);
  });

  test("answers a snapBallCircle request in full-frame pixels", () => {
    const truth = { x: 150.6, y: 60.3, radius: 9 };
    engine.setFrame(renderFrame(truth));
    engine.post({
      type: "snapBallCircle",
      requestId: "vision-7",
      x: 152,
      y: 62,
      radius: 12,
    });
    const reply = engine.posted.at(-1) as {
      type: string;
      requestId: string;
      drawnFit: number;
      snapped: Snapped | null;
    };
    expect(reply.type).toBe("ballEdgeFit");
    expect(reply.requestId).toBe("vision-7");
    expect(reply.snapped).not.toBeNull();
    expect(Math.abs(reply.snapped!.x - truth.x)).toBeLessThan(0.25);
    expect(Math.abs(reply.snapped!.y - truth.y)).toBeLessThan(0.25);
    expect(Math.abs(reply.snapped!.radius - truth.radius)).toBeLessThan(0.2);
  });
});
