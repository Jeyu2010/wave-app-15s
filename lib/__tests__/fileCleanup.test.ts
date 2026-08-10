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
    mockDeleteAsync.mockClear();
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
});
