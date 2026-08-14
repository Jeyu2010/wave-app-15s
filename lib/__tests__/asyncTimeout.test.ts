import {
  isOperationTimeoutError,
  withTimeout,
} from "../asyncTimeout";

describe("bounded async operations", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  test("returns a value and clears its timeout", async () => {
    jest.useFakeTimers();
    const result = withTimeout(Promise.resolve("ok"), 500, "test operation");

    await expect(result).resolves.toBe("ok");
    expect(jest.getTimerCount()).toBe(0);
  });

  test("rejects an operation that does not settle in time", async () => {
    jest.useFakeTimers();
    const result = withTimeout(
      new Promise<never>(() => undefined),
      500,
      "test operation"
    );
    const rejection = result.catch((error: unknown) => {
      expect(isOperationTimeoutError(error)).toBe(true);
      expect(error).toMatchObject({
        name: "OperationTimeoutError",
        operation: "test operation",
        timeoutMs: 500,
      });
    });

    jest.advanceTimersByTime(500);
    await rejection;
  });
});
