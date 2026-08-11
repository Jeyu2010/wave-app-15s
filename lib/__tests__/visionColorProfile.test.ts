import fs from "node:fs";
import vm from "node:vm";

type ImageDataLike = {
  width: number;
  height: number;
  data: Uint8ClampedArray;
};

type VisionColorApi = {
  buildProfile(
    image: ImageDataLike,
    x: number,
    y: number,
    radius: number,
    sensitivity: "low" | "med" | "high",
    averageWholeCircle?: boolean
  ): {
    hueHist: number[];
    huePeak: number;
    averageHue: number;
    foregroundChromaticMean: number[];
  } | null;
};

function loadColorApi(): VisionColorApi {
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
    document: {
      getElementById: () => ({ getContext: blankContext }),
    },
    window: {
      addEventListener: () => undefined,
      ReactNativeWebView: { postMessage: () => undefined },
    },
  } as Record<string, unknown>;
  vm.createContext(context);
  vm.runInContext(
    `${script}\nglobalThis.__colorApi = { buildProfile };`,
    context
  );
  return context.__colorApi as VisionColorApi;
}

function greenBallFrame(width: number, height: number): ImageDataLike {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = (y * width + x) * 4;
      const isBall = Math.hypot(x - 40, y - 40) <= 18;
      data[index] = isBall ? 30 : 90;
      data[index + 1] = isBall ? 210 : 55;
      data[index + 2] = isBall ? 60 : 45;
      data[index + 3] = 255;
    }
  }
  return { width, height, data };
}

function blueRimmedGreenBallFrame(
  width: number,
  height: number
): ImageDataLike {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = (y * width + x) * 4;
      const distance = Math.hypot(x - 40, y - 40);
      const isGreenCenter = distance <= 16.6;
      const isBlueRim = distance > 16.6 && distance <= 18;
      data[index] = isGreenCenter ? 30 : isBlueRim ? 30 : 80;
      data[index + 1] = isGreenCenter ? 210 : isBlueRim ? 70 : 80;
      data[index + 2] = isGreenCenter ? 60 : isBlueRim ? 220 : 80;
      data[index + 3] = 255;
    }
  }
  return { width, height, data };
}

describe("ball color profile", () => {
  test("reads a green ball from a fractional gesture circle", () => {
    const profile = loadColorApi().buildProfile(
      greenBallFrame(80, 80),
      40.4,
      39.7,
      17.3,
      "med",
      true
    );

    expect(profile).not.toBeNull();
    expect(profile!.huePeak).toBeGreaterThanOrEqual(65);
    expect(profile!.huePeak).toBeLessThanOrEqual(150);
    expect(profile!.averageHue).toBeGreaterThanOrEqual(65);
    expect(profile!.averageHue).toBeLessThanOrEqual(150);
    expect(profile!.hueHist.reduce((sum, value) => sum + value, 0)).toBeCloseTo(
      1,
      5
    );
    expect(profile!.foregroundChromaticMean.every(Number.isFinite)).toBe(true);
  });

  test("uses the complete fitted circle for the reported average hue", () => {
    const api = loadColorApi();
    const image = blueRimmedGreenBallFrame(80, 80);
    const insetAverage = api.buildProfile(image, 40, 40, 18, "med", false);
    const wholeBallAverage = api.buildProfile(image, 40, 40, 18, "med", true);

    expect(insetAverage).not.toBeNull();
    expect(wholeBallAverage).not.toBeNull();
    expect(wholeBallAverage!.averageHue).toBeGreaterThan(
      insetAverage!.averageHue + 5
    );
    // The peak remains the original tracking diagnostic; only the displayed
    // color now uses the full-circle average.
    expect(wholeBallAverage!.huePeak).toBe(insetAverage!.huePeak);
  });
});
