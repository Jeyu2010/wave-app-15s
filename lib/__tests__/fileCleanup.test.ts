const mockDeleteAsync = jest.fn(async () => undefined);

jest.mock("expo-file-system/legacy", () => ({
  deleteAsync: mockDeleteAsync,
}));

import {
  deleteLocalFileQuietly,
  deleteLocalFilesQuietly,
} from "../fileCleanup";

describe("temporary-file cleanup", () => {
  beforeEach(() => {
    mockDeleteAsync.mockReset();
    mockDeleteAsync.mockResolvedValue(undefined);
  });

  test("deletes only local files and requests idempotent removal", async () => {
    await deleteLocalFileQuietly("file:///tmp/frame.jpg");
    await deleteLocalFileQuietly("https://example.com/frame.jpg");

    expect(mockDeleteAsync).toHaveBeenCalledTimes(1);
    expect(mockDeleteAsync).toHaveBeenCalledWith("file:///tmp/frame.jpg", {
      idempotent: true,
    });
  });

  test("deduplicates batches", async () => {
    await deleteLocalFilesQuietly([
      "file:///tmp/frame.jpg",
      "file:///tmp/frame.jpg",
      undefined,
    ]);

    expect(mockDeleteAsync).toHaveBeenCalledTimes(1);
  });

  test("cleanup failures never escape into measurement processing", async () => {
    mockDeleteAsync.mockRejectedValueOnce(new Error("already removed"));

    await expect(
      deleteLocalFileQuietly("file:///tmp/frame.jpg")
    ).resolves.toBeUndefined();
  });

  test("limits batch cleanup to six active file deletions", async () => {
    let active = 0;
    let maximumActive = 0;
    const releases: (() => void)[] = [];
    mockDeleteAsync.mockImplementation(
      () =>
        new Promise<undefined>((resolve) => {
          active++;
          maximumActive = Math.max(maximumActive, active);
          releases.push(() => {
            active--;
            resolve(undefined);
          });
        })
    );

    const cleanup = deleteLocalFilesQuietly(
      Array.from({ length: 8 }, (_, index) => `file:///tmp/frame-${index}.jpg`)
    );

    expect(mockDeleteAsync).toHaveBeenCalledTimes(6);
    for (const release of releases.splice(0)) release();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mockDeleteAsync).toHaveBeenCalledTimes(8);
    for (const release of releases.splice(0)) release();

    await cleanup;
    expect(maximumActive).toBe(6);
  });
});
