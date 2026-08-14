import {
  shouldReapplyUserSeedAfterRecovery,
  VisionRequestBroker,
} from "../visionRequestBroker";

describe("vision recovery seed policy", () => {
  test("reapplies the user seed until a post-seed detection exists", () => {
    expect(
      shouldReapplyUserSeedAfterRecovery({
        seedApplied: true,
        hasPostSeedDetection: false,
        recoveryTimeSec: 5,
        seedTimeSec: 5,
      })
    ).toBe(true);
    expect(
      shouldReapplyUserSeedAfterRecovery({
        seedApplied: true,
        hasPostSeedDetection: true,
        recoveryTimeSec: 6,
        seedTimeSec: 5,
      })
    ).toBe(false);
    expect(
      shouldReapplyUserSeedAfterRecovery({
        seedApplied: false,
        hasPostSeedDetection: false,
        recoveryTimeSec: 4,
        seedTimeSec: 5,
      })
    ).toBe(false);
  });
});

describe("vision request broker", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  test("matches responses by request ID, even when they arrive out of order", async () => {
    const broker = new VisionRequestBroker();
    const first = broker.create("detections", 1000);
    const second = broker.create("detections", 1000);

    broker.handle({
      type: "detections",
      requestId: second.requestId,
      frameIndex: 2,
    });
    broker.handle({
      type: "detections",
      requestId: first.requestId,
      frameIndex: 1,
    });

    await expect(first.promise).resolves.toMatchObject({ frameIndex: 1 });
    await expect(second.promise).resolves.toMatchObject({ frameIndex: 2 });
    expect(broker.pendingCount).toBe(0);
  });

  test("ignores a late response after its request timed out", async () => {
    jest.useFakeTimers();
    const broker = new VisionRequestBroker();
    const timedOut = broker.create("detections", 100);
    const timedOutAssertion = expect(timedOut.promise).rejects.toThrow(
      "Vision engine timeout"
    );

    jest.advanceTimersByTime(100);
    await timedOutAssertion;

    const current = broker.create("detections", 100);
    expect(
      broker.handle({
        type: "detections",
        requestId: timedOut.requestId,
        frameIndex: 1,
      })
    ).toBe(false);
    broker.handle({
      type: "detections",
      requestId: current.requestId,
      frameIndex: 2,
    });

    await expect(current.promise).resolves.toMatchObject({ frameIndex: 2 });
  });

  test("rejects and clears every request when the engine is lost", async () => {
    const broker = new VisionRequestBroker();
    const first = broker.create("detections", 1000);
    const second = broker.create("trackingReset", 1000);
    const firstAssertion = expect(first.promise).rejects.toThrow("terminated");
    const secondAssertion = expect(second.promise).rejects.toThrow("terminated");

    broker.rejectAll(new Error("Vision engine terminated"));

    await firstAssertion;
    await secondAssertion;
    expect(broker.pendingCount).toBe(0);
  });
});
