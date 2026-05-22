export type ColorProfile = {
    hueHist: number[];
    satRange: [number, number];
    valRange: [number, number];
    huePeak: number;
    sensitivity?: 'low' | 'med' | 'high';
  };
  
  export type Detection = {
    x: number;
    y: number;
    pixelDiameter: number;
    confidence: number;
  };
  
  export type FrameResult = {
    frameIndex: number;
    detection: Detection | null;
  };