import fs from "node:fs";
import vm from "node:vm";

type ImageDataLike = {
  width: number;
  height: number;
  data: Uint8ClampedArray;
};

type VisionWaterApi = {
  estimateWaterRegistration(
    image: ImageDataLike,
    ballId: number,
    x: number,
    y: number,
    diameter: number
  ): { x: number; y: number; confidence: number };
  detectTetherLines(
    image: ImageDataLike,
    x: number,
    y: number,
    diameter: number
  ): { angle: number; score: number }[];
  updateStaticWaterModel(
    ballId: number,
    key: string,
    value: number,
    foreignColor: boolean,
    edge: number
  ): boolean;
};

function loadWaterApi(): VisionWaterApi {
  const source = fs.readFileSync("lib/visionEngine.ts", "utf8");
  const start = source.indexOf("<script>") + "<script>".length;
  const end = source.indexOf("</script>", start);
  const script = source
    .slice(start, end)
    .replace(/\$\{[\s\S]*?\}/g, "10");
  const blankContext = () => ({
    getImageData: () => ({ width: 1, height: 1, data: new Uint8ClampedArray(4) }),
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
    `${script}\nglobalThis.__waterApi = { estimateWaterRegistration, detectTetherLines, updateStaticWaterModel };`,
    context
  );
  return context.__waterApi as VisionWaterApi;
}

function texturedFrame(
  width: number,
  height: number,
  shiftX: number = 0,
  shiftY: number = 0
): ImageDataLike {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const sourceX = x - shiftX;
      const sourceY = y - shiftY;
      const textureHash =
        ((sourceX * 73856093) ^ (sourceY * 19349663)) >>> 0;
      const value =
        sourceX >= 0 && sourceY >= 0 && sourceX < width && sourceY < height
          ? 30 + (textureHash % 190)
          : 10;
      const index = (y * width + x) * 4;
      data[index] = value;
      data[index + 1] = value;
      data[index + 2] = value;
      data[index + 3] = 255;
    }
  }
  return { width, height, data };
}

describe("water-region camera registration and masks", () => {
  test("recovers a translated scene instead of moving fixed strips with pixels", () => {
    const api = loadWaterApi();
    expect(
      api.estimateWaterRegistration(texturedFrame(160, 120), 1, 80, 60, 12)
    ).toMatchObject({ x: 0, y: 0, confidence: 1 });
    const shifted = api.estimateWaterRegistration(
      texturedFrame(160, 120, 4, -3),
      1,
      84,
      57,
      12
    );
    expect(shifted.x).toBeCloseTo(4, 0);
    expect(shifted.y).toBeCloseTo(-3, 0);
    expect(shifted.confidence).toBeGreaterThan(0.3);
  });

  test("finds a thin, coherent line radiating from the ball", () => {
    const api = loadWaterApi();
    const image = texturedFrame(400, 300);
    for (let index = 0; index < image.data.length; index += 4) {
      image.data[index] = 100;
      image.data[index + 1] = 100;
      image.data[index + 2] = 100;
    }
    for (let x = 213; x <= 300; x++) {
      for (let y = 148; y <= 152; y++) {
        const index = (y * image.width + x) * 4;
        image.data[index] = 5;
        image.data[index + 1] = 5;
        image.data[index + 2] = 5;
      }
    }
    const lines = api.detectTetherLines(image, 200, 150, 20);
    expect(lines.length).toBeGreaterThan(0);
    expect(Math.abs(lines[0].angle)).toBeLessThan(Math.PI / 18);
  });

  test("requires a persistent static contaminant before masking it", () => {
    const api = loadWaterApi();
    for (let frame = 0; frame < 19; frame++) {
      expect(api.updateStaticWaterModel(1, "left:0:10", 8, true, 20)).toBe(false);
    }
    expect(api.updateStaticWaterModel(1, "left:0:10", 8, true, 20)).toBe(true);
  });
});
