import * as FileSystem from "expo-file-system/legacy";
import { withTimeout } from "./asyncTimeout";

const FILE_DELETE_TIMEOUT_MS = 3000;
const MAX_PARALLEL_DELETIONS = 6;

function isLocalFileUri(uri: string | null | undefined): uri is string {
  return typeof uri === "string" && uri.startsWith("file://");
}

export async function deleteLocalFileQuietly(
  uri: string | null | undefined
): Promise<void> {
  if (!isLocalFileUri(uri)) return;
  try {
    await withTimeout(
      FileSystem.deleteAsync(uri, { idempotent: true }),
      FILE_DELETE_TIMEOUT_MS,
      "Temporary file cleanup"
    );
  } catch {
    // Cleanup must never turn a usable measurement into an error.
  }
}

export async function deleteLocalFilesQuietly(
  uris: Iterable<string | null | undefined>
): Promise<void> {
  const uniqueUris = Array.from(new Set(Array.from(uris).filter(isLocalFileUri)));
  let nextIndex = 0;
  const workerCount = Math.min(MAX_PARALLEL_DELETIONS, uniqueUris.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < uniqueUris.length) {
        const uri = uniqueUris[nextIndex++];
        await deleteLocalFileQuietly(uri);
      }
    })
  );
}
