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
    satRange: [number, number];
    valRange: [number, number];
    measuredSatRange: [number, number];
    measuredValRange: [number, number];
    foregroundColorMean: number[];
    foregroundLuminanceMean: number;
    foregroundSaturationMean: number;
    foregroundValueMean: number;
    foregroundSampleCount: number;
    backgroundColorMean: number[] | null;
    backgroundLuminanceMean: number | null;
    backgroundSatRange: [number, number] | null;
    backgroundValRange: [number, number] | null;
    backgroundSampleCount: number;
    sampleRadiusPx: number;
    foregroundRadiusFraction: number;
    backgroundRingFraction: [number, number];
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

describe("Circling1 appearance profile", () => {
  test("records the ball's average color and brightness", () => {
    const profile = loadColorApi().buildProfile(
      greenBallFrame(80, 80),
      40,
      40,
      18,
      "med",
      true
    );

    expect(profile).not.toBeNull();
    // The ball body is a flat rgb(30, 210, 60).
    expect(profile!.foregroundColorMean[0]).toBeCloseTo(30, 0);
    expect(profile!.foregroundColorMean[1]).toBeCloseTo(210, 0);
    expect(profile!.foregroundColorMean[2]).toBeCloseTo(60, 0);
    expect(profile!.foregroundLuminanceMean).toBeCloseTo(
      0.2126 * 30 + 0.7152 * 210 + 0.0722 * 60,
      1
    );
    expect(profile!.foregroundSampleCount).toBeGreaterThan(0);
  });

  test("records the surrounding-background ring separately from the ball", () => {
    const profile = loadColorApi().buildProfile(
      greenBallFrame(80, 80),
      40,
      40,
      18,
      "med",
      true
    );

    expect(profile).not.toBeNull();
    // The water around the ball is a flat rgb(90, 55, 45).
    expect(profile!.backgroundColorMean![0]).toBeCloseTo(90, 0);
    expect(profile!.backgroundColorMean![1]).toBeCloseTo(55, 0);
    expect(profile!.backgroundColorMean![2]).toBeCloseTo(45, 0);
    expect(profile!.backgroundLuminanceMean).toBeCloseTo(
      0.2126 * 90 + 0.7152 * 55 + 0.0722 * 45,
      1
    );
    expect(profile!.backgroundSampleCount).toBeGreaterThan(0);
    expect(profile!.backgroundSatRange).not.toBeNull();
    expect(profile!.backgroundValRange).not.toBeNull();
    // Ball and background must not collapse into one another.
    expect(profile!.foregroundLuminanceMean).toBeGreaterThan(
      profile!.backgroundLuminanceMean! + 50
    );
  });

  test("keeps measured ranges unexpanded while matching ranges widen", () => {
    const api = loadColorApi();
    const image = greenBallFrame(80, 80);
    const low = api.buildProfile(image, 40, 40, 18, "low", true);
    const high = api.buildProfile(image, 40, 40, 18, "high", true);

    expect(low).not.toBeNull();
    expect(high).not.toBeNull();
    // Sensitivity must not rewrite what was actually observed.
    expect(high!.measuredSatRange).toEqual(low!.measuredSatRange);
    expect(high!.measuredValRange).toEqual(low!.measuredValRange);
    // The matching window still widens with sensitivity.
    expect(high!.satRange[0]).toBeLessThan(low!.satRange[0]);
    expect(high!.valRange[0]).toBeLessThan(low!.valRange[0]);
    // A flat ball has a single observed value, inside the matching window.
    expect(low!.measuredSatRange[0]).toBe(low!.measuredSatRange[1]);
    expect(low!.measuredSatRange[0]).toBeGreaterThanOrEqual(low!.satRange[0]);
    expect(low!.measuredSatRange[1]).toBeLessThanOrEqual(low!.satRange[1]);
    expect(low!.foregroundSaturationMean).toBeCloseTo(
      low!.measuredSatRange[0],
      5
    );
    expect(low!.foregroundValueMean).toBeCloseTo(low!.measuredValRange[0], 5);
  });

  test("keeps the rim outside the inner 92% out of the ball color", () => {
    const profile = loadColorApi().buildProfile(
      blueRimmedGreenBallFrame(80, 80),
      40,
      40,
      18,
      "med",
      true
    );

    expect(profile).not.toBeNull();
    // The blue rim sits between 16.6 and 18 px, so a full-radius sample would
    // drag the blue channel up toward 220.
    expect(profile!.foregroundColorMean[2]).toBeLessThan(90);
    expect(profile!.foregroundColorMean[1]).toBeGreaterThan(180);
  });

  test("records the sampling geometry it used", () => {
    const profile = loadColorApi().buildProfile(
      greenBallFrame(80, 80),
      40,
      40,
      18,
      "med",
      true
    );

    expect(profile).not.toBeNull();
    expect(profile!.sampleRadiusPx).toBeCloseTo(18, 5);
    expect(profile!.foregroundRadiusFraction).toBeCloseTo(0.92, 5);
    expect(profile!.backgroundRingFraction).toEqual([1.18, 1.75]);
  });
});
