export class VisionRequestTimeoutError extends Error {
  readonly requestId: string;
  readonly responseType: string;
  readonly timeoutMs: number;

  constructor(requestId: string, responseType: string, timeoutMs: number) {
    super(`Vision engine timeout (${responseType}) after ${timeoutMs} ms`);
    this.name = "VisionRequestTimeoutError";
    this.requestId = requestId;
    this.responseType = responseType;
    this.timeoutMs = timeoutMs;
  }
}

export function isVisionRequestTimeoutError(
  error: unknown
): error is VisionRequestTimeoutError {
  return error instanceof VisionRequestTimeoutError;
}

export function shouldReapplyUserSeedAfterRecovery({
  seedApplied,
  hasPostSeedDetection,
  recoveryTimeSec,
  seedTimeSec,
}: {
  seedApplied: boolean;
  hasPostSeedDetection: boolean;
  recoveryTimeSec: number;
  seedTimeSec: number;
}): boolean {
  return (
    seedApplied &&
    !hasPostSeedDetection &&
    Number.isFinite(recoveryTimeSec) &&
    recoveryTimeSec >= seedTimeSec
  );
}

type PendingRequest = {
  responseType: string;
  resolve: (message: any) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export type VisionRequest = {
  requestId: string;
  promise: Promise<any>;
};

export class VisionRequestBroker {
  private requestSequence = 0;
  private readonly pending = new Map<string, PendingRequest>();

  create(responseType: string, timeoutMs: number): VisionRequest {
    const requestId = `vision-${++this.requestSequence}`;
    let resolvePromise!: (message: any) => void;
    let rejectPromise!: (error: Error) => void;
    const promise = new Promise<any>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });
    const timer = setTimeout(() => {
      const request = this.pending.get(requestId);
      if (!request) return;
      this.pending.delete(requestId);
      request.reject(
        new VisionRequestTimeoutError(requestId, responseType, timeoutMs)
      );
    }, timeoutMs);

    this.pending.set(requestId, {
      responseType,
      resolve: resolvePromise,
      reject: rejectPromise,
      timer,
    });
    return { requestId, promise };
  }

  reject(requestId: string, error: Error): boolean {
    const request = this.pending.get(requestId);
    if (!request) return false;
    this.pending.delete(requestId);
    clearTimeout(request.timer);
    request.reject(error);
    return true;
  }

  handle(message: any): boolean {
    const requestId =
      typeof message?.requestId === "string" ? message.requestId : undefined;
    if (!requestId) return false;
    const request = this.pending.get(requestId);
    if (!request) return false;

    this.pending.delete(requestId);
    clearTimeout(request.timer);
    if (message.type === "error") {
      request.reject(
        new Error(message.message || "Vision engine request failed")
      );
      return true;
    }
    if (message.type !== request.responseType) {
      request.reject(
        new Error(
          `Vision engine returned ${String(message.type)} for ${request.responseType}`
        )
      );
      return true;
    }
    request.resolve(message);
    return true;
  }

  rejectAll(error: Error): void {
    const requests = Array.from(this.pending.values());
    this.pending.clear();
    for (const request of requests) {
      clearTimeout(request.timer);
      request.reject(error);
    }
  }

  get pendingCount(): number {
    return this.pending.size;
  }
}
