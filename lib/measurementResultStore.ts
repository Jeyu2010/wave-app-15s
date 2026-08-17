import AsyncStorage from "@react-native-async-storage/async-storage";
import { withTimeout } from "./asyncTimeout";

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

export type MeasurementAnalysisStatus =
  | "complete"
  | "low-quality"
  | "diagnostic-only";

export const MEASUREMENT_QUALITY_ISSUES = [
  "too-few-frames",
  "frame-extraction-interrupted",
  "frame-analysis-interrupted",
  "vision-engine-recovered",
  "ball-not-found",
  "ball-track-static",
  "relaxed-tracking-confidence",
  "low-tracking-confidence",
  "relaxed-ball-size",
  "invalid-ball-size",
  "geometry-frame-rejections",
  "relaxed-stationary-filter",
  "weak-reference-coverage",
  "reference-track-unavailable",
  "relaxed-ball-period",
  "relaxed-water-period",
  "water-supported-ball-period",
  "period-unavailable",
  "water-period-unavailable",
  "period-disagreement",
  "relaxed-segment-coverage",
  "relaxed-diameter-filter",
  "partial-segments",
  "reference-amplitude-unavailable",
] as const;

export type MeasurementQualityIssue =
  (typeof MEASUREMENT_QUALITY_ISSUES)[number];

export type StoredMeasurementResult = {
  /** Missing only when a diagnostic-only run could not measure a period. */
  T?: number;
  /** Missing only when a diagnostic-only run could not measure a reference amplitude. */
  As?: number;
  Tconf?: number;
  points: MeasurementPointPayload[];
  analysisStatus?: MeasurementAnalysisStatus;
  /** Stable reason codes translated by the Results screen. */
  qualityIssues?: MeasurementQualityIssue[];
  debug?: Record<string, unknown> | null;
};

export const MAX_STORED_RESULTS = 20;
export const MEASUREMENT_RESULT_STORAGE_TIMEOUT_MS = 3000;
const STORAGE_INDEX_KEY = "@wave-depth/measurement-results/index-v1";
const STORAGE_RESULT_PREFIX = "@wave-depth/measurement-results/result-v1/";
const results = new Map<string, StoredMeasurementResult>();
const qualityIssueSet = new Set<string>(MEASUREMENT_QUALITY_ISSUES);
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

function enqueuePersistence(
  operation: (isActive: () => boolean) => Promise<void>
): Promise<void> {
  const run = () => {
    let active = true;
    const operationPromise = Promise.resolve().then(() =>
      operation(() => active)
    );
    return withTimeout(
      operationPromise,
      MEASUREMENT_RESULT_STORAGE_TIMEOUT_MS,
      "Measurement result persistence"
    ).finally(() => {
      // Native storage promises cannot be cancelled. Callers check this flag
      // between writes so an operation that finishes after its timeout cannot
      // overwrite a newer index.
      active = false;
    });
  };
  const next = persistenceQueue.then(run, run);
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

export function attachReferenceComponentAmplitudes(
  components: readonly MeasurementComponentPayload[],
  referenceComponents: readonly MeasurementComponentPayload[],
  periodTolerance: number = 0.001
): MeasurementComponentPayload[] {
  return components.flatMap((component) => {
    const reference = referenceComponents.find(
      (candidate) =>
        Math.abs(candidate.period - component.period) < periodTolerance &&
        finiteNumber(candidate.amplitude) &&
        candidate.amplitude > 0
    );
    return reference
      ? [{ ...component, refAmplitude: reference.amplitude }]
      : [];
  });
}

function optionalFiniteNumber(value: unknown): value is number | undefined {
  return value === undefined || finiteNumber(value);
}

function optionalPositiveNumber(value: unknown): value is number | undefined {
  return value === undefined || (finiteNumber(value) && value > 0);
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
  const analysisStatus = result.analysisStatus ?? "complete";
  const validStatus =
    analysisStatus === "complete" ||
    analysisStatus === "low-quality" ||
    analysisStatus === "diagnostic-only";
  const validIssues =
    result.qualityIssues === undefined ||
    (Array.isArray(result.qualityIssues) &&
      result.qualityIssues.every(
        (issue) => typeof issue === "string" && qualityIssueSet.has(issue)
      ));
  const points = Array.isArray(result.points) ? result.points : null;
  const validSharedFields =
    validStatus &&
    optionalFiniteNumber(result.Tconf) &&
    points !== null &&
    points.every(validPoint) &&
    validIssues &&
    (result.debug === undefined ||
      result.debug === null ||
      (typeof result.debug === "object" && !Array.isArray(result.debug)));

  if (!validSharedFields) return null;

  if (analysisStatus === "diagnostic-only") {
    if (
      !optionalPositiveNumber(result.T) ||
      !optionalPositiveNumber(result.As)
    ) {
      return null;
    }
    return result as StoredMeasurementResult;
  }

  if (
    !finiteNumber(result.T) ||
    result.T <= 0 ||
    !finiteNumber(result.As) ||
    result.As <= 0 ||
    points === null ||
    points.length === 0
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
  await enqueuePersistence(async (isActive) => {
    const oldIndex = await readStoredIndex();
    if (!isActive()) return;
    const newIndex = [...oldIndex.filter((storedId) => storedId !== id), id];
    const evictedIds = newIndex.splice(
      0,
      Math.max(0, newIndex.length - MAX_STORED_RESULTS)
    );
    await AsyncStorage.setItem(storageKey(id), JSON.stringify(validated));
    if (!isActive()) return;
    await AsyncStorage.setItem(STORAGE_INDEX_KEY, JSON.stringify(newIndex));
    if (isActive() && evictedIds.length > 0) {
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
    const raw = await withTimeout(
      AsyncStorage.getItem(storageKey(id)),
      MEASUREMENT_RESULT_STORAGE_TIMEOUT_MS,
      "Measurement result load"
    );
    if (!raw) return null;
    const validated = validateMeasurementResult(JSON.parse(raw));
    if (!validated) {
      await withTimeout(
        AsyncStorage.removeItem(storageKey(id)),
        MEASUREMENT_RESULT_STORAGE_TIMEOUT_MS,
        "Invalid measurement result cleanup"
      );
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
  await enqueuePersistence(async (isActive) => {
    const ids = await readStoredIndex();
    if (isActive()) {
      await AsyncStorage.multiRemove([
        STORAGE_INDEX_KEY,
        ...ids.map(storageKey),
      ]);
    }
  }).catch(() => undefined);
}
