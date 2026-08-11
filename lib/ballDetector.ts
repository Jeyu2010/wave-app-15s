export type ColorProfile = {
    hueHist: number[];
    satRange: [number, number];
    valRange: [number, number];
    huePeak: number;
    averageHue?: number;
    sensitivity?: 'low' | 'med' | 'high';
    foregroundChromaticMean?: [number, number, number];
    foregroundChromaticStd?: [number, number, number];
    backgroundChromaticMean?: [number, number, number];
    backgroundChromaticStd?: [number, number, number];
    backgroundHueHist?: number[];
    sampleRadiusPx?: number;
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
  };
  
  export type FrameResult = {
    frameIndex: number;
    detection: Detection | null;
  };
