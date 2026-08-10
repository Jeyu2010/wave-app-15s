const persistedValues = new Map<string, string>();

jest.mock("@react-native-async-storage/async-storage", () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(async (key: string) => persistedValues.get(key) ?? null),
    setItem: jest.fn(async (key: string, value: string) => {
      persistedValues.set(key, value);
    }),
    removeItem: jest.fn(async (key: string) => {
      persistedValues.delete(key);
    }),
    multiRemove: jest.fn(async (keys: string[]) => {
      keys.forEach((key) => persistedValues.delete(key));
    }),
  },
}));

import {
  clearMeasurementResultsForTests,
  getMeasurementResult,
  loadMeasurementResult,
  MAX_STORED_RESULTS,
  saveMeasurementResult,
  validateMeasurementResult,
} from "../measurementResultStore";

describe("measurement result store", () => {
  beforeEach(async () => {
    await clearMeasurementResultsForTests();
  });

  test("stores a valid result behind a short identifier", async () => {
    const result = {
      T: 5,
      Tconf: 0.7,
      As: 0.2,
      points: [{ distance: 0, amplitude: 0.2 }],
      debug: { trackPath: Array.from({ length: 180 }, (_, f) => ({ f })) },
    };

    const id = await saveMeasurementResult(result);

    expect(id.length).toBeLessThan(40);
    expect(getMeasurementResult(id)).toBe(result);
  });

  test("rejects malformed route payloads instead of letting results crash", () => {
    expect(validateMeasurementResult(null)).toBeNull();
    expect(
      validateMeasurementResult({
        T: 5,
        As: 0.2,
        points: [{ distance: 0, amplitude: "bad" }],
      })
    ).toBeNull();
  });

  test("restores a result from durable storage", async () => {
    const result = {
      T: 5,
      As: 0.2,
      points: [{ distance: 0, amplitude: 0.2 }],
    };
    const id = await saveMeasurementResult(result);

    // Clearing the module cache is deliberately avoided; loading an ID that is
    // not in memory exercises the same persistence path used after an app relaunch.
    const storedKey = [...persistedValues.keys()].find((key) => key.endsWith(id));
    expect(storedKey).toBeDefined();
    await clearMeasurementResultsForTests();
    if (storedKey) persistedValues.set(storedKey, JSON.stringify(result));

    expect(await loadMeasurementResult(id)).toEqual(result);
  });

  test("keeps only the configured number of recent measurements", async () => {
    const ids: string[] = [];
    for (let index = 0; index < MAX_STORED_RESULTS + 2; index++) {
      ids.push(await saveMeasurementResult({
        T: 5,
        As: 0.2,
        points: [{ distance: index, amplitude: 0.2 }],
      }));
    }

    expect(getMeasurementResult(ids[0])).toBeNull();
    expect(getMeasurementResult(ids.at(-1)!)).not.toBeNull();
  });
});
