import fs from "node:fs";

describe("WaveDepthCaptureView availability", () => {
  afterEach(() => {
    jest.resetModules();
    jest.dontMock("react-native");
  });

  test("does not require the custom view when the installed client lacks it", () => {
    const requireNativeComponent = jest.fn();
    const getViewManagerConfig = jest.fn();
    jest.doMock("react-native", () => ({
      NativeModules: {},
      Platform: { OS: "ios" },
      UIManager: { getViewManagerConfig },
      requireNativeComponent,
    }));

    const capture = require("../waveDepthCapture");

    expect(capture.isWaveDepthCaptureViewAvailable).toBe(false);
    expect(capture.WaveDepthCaptureView).toBeNull();
    expect(getViewManagerConfig).not.toHaveBeenCalled();
    expect(requireNativeComponent).not.toHaveBeenCalled();
  });

  test("uses the calibrated custom view when it is registered", () => {
    const nativeView = () => null;
    const requireNativeComponent = jest.fn(() => nativeView);
    const hasViewManagerConfig = jest.fn(() => true);
    jest.doMock("react-native", () => ({
      NativeModules: { WaveDepthCameraZoom: {} },
      Platform: { OS: "ios" },
      UIManager: { hasViewManagerConfig },
      requireNativeComponent,
    }));

    const capture = require("../waveDepthCapture");

    expect(capture.isWaveDepthCaptureViewAvailable).toBe(true);
    expect(capture.WaveDepthCaptureView).toBe(nativeView);
    expect(hasViewManagerConfig).toHaveBeenCalledWith("WaveDepthCaptureView");
    expect(requireNativeComponent).toHaveBeenCalledWith(
      "WaveDepthCaptureView"
    );
  });

  test("creates a unique native movie URL for every recording", () => {
    const source = fs.readFileSync(
      "ios/myapp/WaveDepthCaptureView.swift",
      "utf8"
    );

    expect(source).toContain(
      '.appendingPathComponent("WaveDepth-\\(UUID().uuidString).mov")'
    );
    expect(source).not.toContain('"WaveDepth-(UUID().uuidString).mov"');
  });

  test("enforces the supported recording duration in both camera paths", () => {
    const nativeSource = fs.readFileSync(
      "ios/myapp/WaveDepthCaptureView.swift",
      "utf8"
    );
    const bridgeSource = fs.readFileSync(
      "ios/myapp/WaveDepthCameraZoomBridge.m",
      "utf8"
    );
    const recordSource = fs.readFileSync("app/(tabs)/record.tsx", "utf8");

    expect(nativeSource).toContain("movieOutput.maxRecordedDuration = CMTime(");
    expect(bridgeSource).toContain(
      "RCT_EXPORT_VIEW_PROPERTY(maximumDurationSec, NSNumber)"
    );
    expect(recordSource).toContain(
      "maximumDurationSec={MAX_ANALYZED_DURATION_SEC}"
    );
    expect(recordSource).toContain(
      "maxDuration: MAX_ANALYZED_DURATION_SEC"
    );
  });
});
