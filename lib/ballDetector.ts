/**
 * One circled ball's appearance. `satRange`/`valRange` are the sensitivity-
 * expanded windows the backprojector matches against; everything prefixed
 * `measured`/`foreground`/`background` is the raw appearance recorded at the
 * moment of circling and is never widened.
 */
export type ColorProfile = {
    hueHist: number[];
    satRange: [number, number];
    valRange: [number, number];
    huePeak: number;
    averageHue?: number;
    sensitivity?: 'low' | 'med' | 'high';
    /** Saturation/value ranges as observed, before sensitivity expansion. */
    measuredSatRange?: [number, number];
    measuredValRange?: [number, number];
    foregroundChromaticMean?: [number, number, number];
    foregroundChromaticStd?: [number, number, number];
    /** C — mean ball color, 0-255 per channel, from the inner 92%. */
    foregroundColorMean?: [number, number, number];
    /** B — mean Rec.709 luma of the ball, 0-255. */
    foregroundLuminanceMean?: number;
    foregroundSaturationMean?: number;
    foregroundValueMean?: number;
    foregroundSampleCount?: number;
    backgroundChromaticMean?: [number, number, number];
    backgroundChromaticStd?: [number, number, number];
    backgroundHueHist?: number[];
    backgroundColorMean?: [number, number, number];
    backgroundLuminanceMean?: number;
    backgroundSaturationMean?: number;
    backgroundValueMean?: number;
    backgroundSatRange?: [number, number];
    backgroundValRange?: [number, number];
    backgroundSampleCount?: number;
    sampleRadiusPx?: number;
    /** Sampling geometry used, so a later profile can be compared like-for-like. */
    foregroundRadiusFraction?: number;
    backgroundRingFraction?: [number, number];
  };
  
  export type Detection = {
    x: number;
    y: number;
    pixelDiameter: number;
    confidence: number;
    localizationUncertaintyPx?: number;
    radiusUncertaintyPx?: number;
    circularity?: number;
    circleResidualPx?: number;
    /** Share of a PXD2-sized ball the blob covers; below 1 when water hides part. */
    visibleFraction?: number;
    /** Water hid part of the ball, so its detected diameter reads small. */
    partlyHidden?: boolean;
  };
  
  export type FrameResult = {
    frameIndex: number;
    detection: Detection | null;
  };
