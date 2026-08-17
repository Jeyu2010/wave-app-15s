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

import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  clearMeasurementResultsForTests,
  getMeasurementResult,
  loadMeasurementResult,
  MEASUREMENT_RESULT_STORAGE_TIMEOUT_MS,
  MAX_STORED_RESULTS,
  saveMeasurementResult,
  type StoredMeasurementResult,
  validateMeasurementResult,
} from "../measurementResultStore";

describe("measurement result store", () => {
  beforeEach(async () => {
    jest.useRealTimers();
    (AsyncStorage.getItem as jest.Mock).mockImplementation(
      async (key: string) => persistedValues.get(key) ?? null
    );
    (AsyncStorage.setItem as jest.Mock).mockImplementation(
      async (key: string, value: string) => {
        persistedValues.set(key, value);
      }
    );
    (AsyncStorage.removeItem as jest.Mock).mockImplementation(
      async (key: string) => {
        persistedValues.delete(key);
      }
    );
    (AsyncStorage.multiRemove as jest.Mock).mockImplementation(
      async (keys: string[]) => {
        keys.forEach((key) => persistedValues.delete(key));
      }
    );
    persistedValues.clear();
    await clearMeasurementResultsForTests();
  });

  afterEach(() => {
    jest.useRealTimers();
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

  test("accepts a section number on a point", () => {
    expect(
      validateMeasurementResult({
        T: 5,
        As: 0.2,
        points: [{ section: 3, distance: 0, amplitude: 0.2 }],
      })
    ).not.toBeNull();
    expect(
      validateMeasurementResult({
        T: 5,
        As: 0.2,
        points: [{ section: 0, distance: 0, amplitude: 0.2 }],
      })
    ).toBeNull();
  });

  test("accepts an optional absolute range on a point", () => {
    expect(
      validateMeasurementResult({
        T: 5,
        As: 0.2,
        points: [{ distance: 0, amplitude: 0.2, rangeM: 14.5 }],
      })
    ).not.toBeNull();
    expect(
      validateMeasurementResult({
        T: 5,
        As: 0.2,
        points: [{ distance: 0, amplitude: 0.2, rangeM: -1 }],
      })
    ).toBeNull();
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

  test("stores diagnostic-only results without inventing physics inputs", async () => {
    const result: StoredMeasurementResult = {
      points: [],
      debug: {
        extractedFrames: 600,
        detectedFrames: 240,
        trackingCoverage: 0.4,
      },
    };

    const id = await saveMeasurementResult(result);

    expect(getMeasurementResult(id)).toBe(result);
    expect(validateMeasurementResult(result)).toBe(result);
  });

  test("stores a diagnostic period without requiring a reference amplitude", () => {
    const result = {
      analysisStatus: "diagnostic-only" as const,
      qualityIssues: ["reference-amplitude-unavailable"],
      T: 5.4,
      points: [],
      debug: { calculationPeriod: 5.4 },
    };

    expect(validateMeasurementResult(result)).toBe(result);
  });

  test("keeps a partial measurement instead of discarding it", () => {
    // Analysis that stopped early still has diagnostics worth showing.
    expect(
      validateMeasurementResult({
        points: [],
        debug: { stoppedAt: "period-unavailable" },
      })
    ).not.toBeNull();
    // A period without an amplitude is still worth keeping.
    expect(validateMeasurementResult({ T: 5, points: [] })).not.toBeNull();
    // As are the points themselves when the period could not be measured.
    expect(
      validateMeasurementResult({
        points: [{ distance: 0, amplitude: 0.2 }],
      })
    ).not.toBeNull();
  });

  test("still rejects values that would corrupt the physics", () => {
    expect(validateMeasurementResult({ T: 0, points: [] })).toBeNull();
    expect(validateMeasurementResult({ As: -1, points: [] })).toBeNull();
    expect(validateMeasurementResult({ Tconf: NaN, points: [] })).toBeNull();
    expect(validateMeasurementResult({ points: "nope" })).toBeNull();
    expect(validateMeasurementResult({ points: [], debug: [] })).toBeNull();
    expect(validateMeasurementResult(null)).toBeNull();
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

  test("opens the in-memory result when durable storage never settles", async () => {
    jest.useFakeTimers();
    (AsyncStorage.setItem as jest.Mock).mockImplementationOnce(
      () => new Promise<void>(() => undefined)
    );
    const result = {
      T: 5,
      As: 0.2,
      points: [{ distance: 0, amplitude: 0.2 }],
    };

    const pendingSave = saveMeasurementResult(result);
    await jest.advanceTimersByTimeAsync(
      MEASUREMENT_RESULT_STORAGE_TIMEOUT_MS
    );
    const id = await pendingSave;

    expect(getMeasurementResult(id)).toBe(result);

    // A timed-out native promise must not permanently poison later saves.
    const nextId = await saveMeasurementResult({
      ...result,
      points: [{ distance: 1, amplitude: 0.2 }],
    });
    expect([...persistedValues.keys()].some((key) => key.endsWith(nextId))).toBe(
      true
    );
  });

  test("returns from a persisted-result load when storage never settles", async () => {
    jest.useFakeTimers();
    (AsyncStorage.getItem as jest.Mock).mockImplementationOnce(
      () => new Promise<string | null>(() => undefined)
    );

    const pendingLoad = loadMeasurementResult("missing-after-timeout");
    await jest.advanceTimersByTimeAsync(
      MEASUREMENT_RESULT_STORAGE_TIMEOUT_MS
    );

    await expect(pendingLoad).resolves.toBeNull();
  });
});
