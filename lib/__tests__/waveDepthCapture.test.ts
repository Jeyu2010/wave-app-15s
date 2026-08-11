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
});
