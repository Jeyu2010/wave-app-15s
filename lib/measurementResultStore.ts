import AsyncStorage from "@react-native-async-storage/async-storage";

export type MeasurementComponentPayload = {
  period: number;
  amplitude: number;
  refAmplitude?: number;
  weight?: number;
  confidence?: number;
};

export type MeasurementPointPayload = {
  distance: number;
  amplitude: number;
  period?: number;
  periodConf?: number;
  components?: MeasurementComponentPayload[];
};

export type StoredMeasurementResult = {
  T: number;
  As: number;
  Tconf?: number;
  points: MeasurementPointPayload[];
  debug?: Record<string, unknown> | null;
};

export const MAX_STORED_RESULTS = 20;
const STORAGE_INDEX_KEY = "@wave-depth/measurement-results/index-v1";
const STORAGE_RESULT_PREFIX = "@wave-depth/measurement-results/result-v1/";
const results = new Map<string, StoredMeasurementResult>();
let resultCounter = 0;
let persistenceQueue: Promise<void> = Promise.resolve();

function storageKey(id: string): string {
  return `${STORAGE_RESULT_PREFIX}${id}`;
}

function trimMemoryCache(): void {
  while (results.size > MAX_STORED_RESULTS) {
    const oldestId = results.keys().next().value as string | undefined;
    if (!oldestId) break;
    results.delete(oldestId);
  }
}

function enqueuePersistence(operation: () => Promise<void>): Promise<void> {
  const next = persistenceQueue.then(operation, operation);
  persistenceQueue = next.catch(() => undefined);
  return next;
}

async function readStoredIndex(): Promise<string[]> {
  const raw = await AsyncStorage.getItem(STORAGE_INDEX_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((id): id is string => typeof id === "string")
      : [];
  } catch {
    return [];
  }
}

function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function optionalFiniteNumber(value: unknown): value is number | undefined {
  return value === undefined || finiteNumber(value);
}

function validComponent(value: unknown): value is MeasurementComponentPayload {
  if (!value || typeof value !== "object") return false;
  const component = value as Partial<MeasurementComponentPayload>;
  return (
    finiteNumber(component.period) &&
    component.period > 0 &&
    finiteNumber(component.amplitude) &&
    component.amplitude > 0 &&
    optionalFiniteNumber(component.refAmplitude) &&
    optionalFiniteNumber(component.weight) &&
    optionalFiniteNumber(component.confidence)
  );
}

function validPoint(value: unknown): value is MeasurementPointPayload {
  if (!value || typeof value !== "object") return false;
  const point = value as Partial<MeasurementPointPayload>;
  return (
    finiteNumber(point.distance) &&
    finiteNumber(point.amplitude) &&
    point.amplitude > 0 &&
    optionalFiniteNumber(point.period) &&
    optionalFiniteNumber(point.periodConf) &&
    (point.components === undefined ||
      (Array.isArray(point.components) && point.components.every(validComponent)))
  );
}

export function validateMeasurementResult(
  value: unknown
): StoredMeasurementResult | null {
  if (!value || typeof value !== "object") return null;
  const result = value as Partial<StoredMeasurementResult>;
  if (
    !finiteNumber(result.T) ||
    result.T <= 0 ||
    !finiteNumber(result.As) ||
    result.As <= 0 ||
    !optionalFiniteNumber(result.Tconf) ||
    !Array.isArray(result.points) ||
    result.points.length === 0 ||
    !result.points.every(validPoint) ||
    (result.debug !== undefined &&
      result.debug !== null &&
      typeof result.debug !== "object")
  ) {
    return null;
  }

  return result as StoredMeasurementResult;
}

export async function saveMeasurementResult(
  value: StoredMeasurementResult
): Promise<string> {
  const validated = validateMeasurementResult(value);
  if (!validated) throw new Error("Invalid measurement result");

  const id = `${Date.now().toString(36)}-${(resultCounter++).toString(36)}`;
  results.set(id, validated);
  trimMemoryCache();

  // A storage failure must not prevent the current measurement from opening;
  // the in-memory cache above remains available for this app session.
  await enqueuePersistence(async () => {
    const oldIndex = await readStoredIndex();
    const newIndex = [...oldIndex.filter((storedId) => storedId !== id), id];
    const evictedIds = newIndex.splice(
      0,
      Math.max(0, newIndex.length - MAX_STORED_RESULTS)
    );
    await AsyncStorage.setItem(storageKey(id), JSON.stringify(validated));
    await AsyncStorage.setItem(STORAGE_INDEX_KEY, JSON.stringify(newIndex));
    if (evictedIds.length > 0) {
      await AsyncStorage.multiRemove(evictedIds.map(storageKey));
    }
  }).catch(() => undefined);

  return id;
}

export function getMeasurementResult(id: string): StoredMeasurementResult | null {
  return results.get(id) ?? null;
}

export async function loadMeasurementResult(
  id: string
): Promise<StoredMeasurementResult | null> {
  const cached = getMeasurementResult(id);
  if (cached) return cached;

  try {
    const raw = await AsyncStorage.getItem(storageKey(id));
    if (!raw) return null;
    const validated = validateMeasurementResult(JSON.parse(raw));
    if (!validated) {
      await AsyncStorage.removeItem(storageKey(id));
      return null;
    }
    results.set(id, validated);
    trimMemoryCache();
    return validated;
  } catch {
    return null;
  }
}

export async function clearMeasurementResultsForTests(): Promise<void> {
  results.clear();
  resultCounter = 0;
  await enqueuePersistence(async () => {
    const ids = await readStoredIndex();
    await AsyncStorage.multiRemove([
      STORAGE_INDEX_KEY,
      ...ids.map(storageKey),
    ]);
  }).catch(() => undefined);
}
