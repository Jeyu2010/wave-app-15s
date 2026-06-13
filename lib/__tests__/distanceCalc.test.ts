import {
  lookupCamera,
  isIPhoneModelId,
  IPHONE_CAMERA_LUT,
  IPHONE_FALLBACK_RATIO,
} from "../iphoneCameraTable";

// expo-device is a native module — mock it so we can simulate different
// runtime conditions (linked vs not linked, known vs unknown modelId).
// getFocalLengthPx also gates on `globalThis.expo.modules.ExpoDevice`
// before calling require, so each test sets that flag too.
let mockModelId: string | null = null;
jest.mock("expo-device", () => ({
  get modelId() {
    return mockModelId;
  },
}));

function setExpoDeviceLinked(linked: boolean) {
  const g = globalThis as any;
  if (linked) {
    g.expo = g.expo ?? {};
    g.expo.modules = g.expo.modules ?? {};
    g.expo.modules.ExpoDevice = {};
  } else if (g.expo?.modules) {
    delete g.expo.modules.ExpoDevice;
  }
}

describe("lookupCamera (LUT)", () => {
  test("returns null when modelId is null", () => {
    expect(lookupCamera(null)).toBeNull();
  });

  test("returns null for unknown modelId", () => {
    expect(lookupCamera("iPhone99,99")).toBeNull();
    expect(lookupCamera("")).toBeNull();
  });

  test("returns the right entry for each iPhone family", () => {
    // iPhone 11
    expect(lookupCamera("iPhone12,1")).toEqual({
      mainFocalMM: 4.25,
      mainSensorWidthMM: 5.6,
    });
    // iPhone 13 Pro
    expect(lookupCamera("iPhone14,2")).toEqual({
      mainFocalMM: 5.7,
      mainSensorWidthMM: 5.6,
    });
    // iPhone 14 Pro Max
    expect(lookupCamera("iPhone15,3")).toEqual({
      mainFocalMM: 6.86,
      mainSensorWidthMM: 6.86,
    });
    // iPhone 15
    expect(lookupCamera("iPhone15,4")).toEqual({
      mainFocalMM: 5.96,
      mainSensorWidthMM: 6.86,
    });
    // iPhone 16 Pro
    expect(lookupCamera("iPhone17,1")).toEqual({
      mainFocalMM: 6.86,
      mainSensorWidthMM: 6.86,
    });
    // iPhone 17 (base) and iPhone 17 Pro / Pro Max / Air
    expect(lookupCamera("iPhone18,3")).toEqual({
      mainFocalMM: 5.96,
      mainSensorWidthMM: 6.86,
    });
    expect(lookupCamera("iPhone18,4")).toEqual({
      mainFocalMM: 5.96,
      mainSensorWidthMM: 6.86,
    });
    expect(lookupCamera("iPhone18,1")).toEqual({
      mainFocalMM: 6.86,
      mainSensorWidthMM: 6.86,
    });
    expect(lookupCamera("iPhone18,2")).toEqual({
      mainFocalMM: 6.86,
      mainSensorWidthMM: 6.86,
    });
  });

  test("isIPhoneModelId matches the iPhoneN,M shape only", () => {
    expect(isIPhoneModelId("iPhone15,3")).toBe(true);
    expect(isIPhoneModelId("iPhone18,2")).toBe(true);
    expect(isIPhoneModelId("iPhone99,99")).toBe(true);
    expect(isIPhoneModelId(null)).toBe(false);
    expect(isIPhoneModelId("")).toBe(false);
    expect(isIPhoneModelId("iPad13,1")).toBe(false);
    expect(isIPhoneModelId("iPhone15")).toBe(false);
    expect(isIPhoneModelId("Pixel 8")).toBe(false);
  });

  test("every LUT entry has positive focal and sensor width", () => {
    for (const [modelId, cal] of Object.entries(IPHONE_CAMERA_LUT)) {
      expect(cal.mainFocalMM).toBeGreaterThan(0);
      expect(cal.mainSensorWidthMM).toBeGreaterThan(0);
      // Sanity: ratio should be in a physically reasonable range for a
      // phone main wide lens (FOV roughly 50° – 80°). Anything outside
      // this means the entry is almost certainly mistyped.
      const ratio = cal.mainFocalMM / cal.mainSensorWidthMM;
      expect(ratio).toBeGreaterThan(0.55);
      expect(ratio).toBeLessThan(1.2);
      // Each entry should be referenced by a plausible iOS modelId.
      expect(modelId).toMatch(/^iPhone\d+,\d+$/);
    }
  });
});

describe("getFocalLengthPx", () => {
  // Pull getFocalLengthPx fresh per test so each test sees the right
  // expo-device state.
  function loadFresh() {
    jest.isolateModules(() => {});
    return require("../distanceCalc") as typeof import("../distanceCalc");
  }

  beforeEach(() => {
    mockModelId = null;
    setExpoDeviceLinked(false);
  });

  test("falls back to default when expo-device is not linked", async () => {
    setExpoDeviceLinked(false);
    mockModelId = "iPhone15,3"; // even with modelId set, guard short-circuits
    const { getFocalLengthPx } = loadFresh();
    const res = await getFocalLengthPx("ignored", 1920);
    expect(res.source).toBe("default");
    // DEFAULT_FOCAL_LENGTH_PX (1920) * (1920/1920) * 1 = 1920
    expect(res.focalPx).toBe(1920);
  });

  test("uses iphone-fallback when modelId looks like an iPhone but is not in LUT", async () => {
    setExpoDeviceLinked(true);
    mockModelId = "iPhone99,99"; // future / unrecognized iPhone
    const { getFocalLengthPx } = loadFresh();
    const res = await getFocalLengthPx("ignored", 3840);
    expect(res.source).toBe("iphone-fallback");
    expect(res.focalPx).toBeCloseTo(IPHONE_FALLBACK_RATIO * 3840, 3);
  });

  test("falls back to generic default when modelId is non-iPhone", async () => {
    setExpoDeviceLinked(true);
    mockModelId = "iPad13,1";
    const { getFocalLengthPx } = loadFresh();
    const res = await getFocalLengthPx("ignored", 3840);
    expect(res.source).toBe("default");
    expect(res.focalPx).toBe(3840);
  });

  test("iPhone 17 family resolves through the LUT (device source)", async () => {
    setExpoDeviceLinked(true);
    const { getFocalLengthPx } = loadFresh();
    for (const modelId of [
      "iPhone18,1",
      "iPhone18,2",
      "iPhone18,3",
      "iPhone18,4",
    ]) {
      mockModelId = modelId;
      const res = await getFocalLengthPx("ignored", 1920);
      expect(res.source).toBe("device");
      // All four currently have ratio 5.96/6.86 or 6.86/6.86 → never default.
      expect(res.focalPx).toBeGreaterThan(0);
    }
  });

  test("uses device LUT when modelId is known", async () => {
    setExpoDeviceLinked(true);
    mockModelId = "iPhone12,1"; // iPhone 11: focal 4.25 / sensor 5.6
    const { getFocalLengthPx } = loadFresh();
    const res = await getFocalLengthPx("ignored", 1920);
    expect(res.source).toBe("device");
    // (4.25 / 5.6) * 1920 * 1 ≈ 1457.14
    expect(res.focalPx).toBeCloseTo((4.25 / 5.6) * 1920, 3);
  });

  test("scales linearly with imageWidth", async () => {
    setExpoDeviceLinked(true);
    mockModelId = "iPhone15,3"; // 6.86 / 6.86 = 1
    const { getFocalLengthPx } = loadFresh();
    const r1080 = await getFocalLengthPx("ignored", 1920);
    const r4k = await getFocalLengthPx("ignored", 3840);
    expect(r1080.focalPx).toBeCloseTo(1920, 3);
    expect(r4k.focalPx).toBeCloseTo(3840, 3);
    expect(r4k.focalPx / r1080.focalPx).toBeCloseTo(2, 6);
  });

  test("device computation matches the documented formula", async () => {
    setExpoDeviceLinked(true);
    mockModelId = "iPhone14,2"; // iPhone 13 Pro: 5.70 / 5.6
    const { getFocalLengthPx } = loadFresh();
    const res = await getFocalLengthPx("ignored", 2160);
    const expected = (5.7 / 5.6) * 2160;
    expect(res.focalPx).toBeCloseTo(expected, 6);
    expect(res.source).toBe("device");
  });
});
