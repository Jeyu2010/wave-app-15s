import * as FileSystem from "expo-file-system/legacy";

function isLocalFileUri(uri: string | null | undefined): uri is string {
  return typeof uri === "string" && uri.startsWith("file://");
}

export async function deleteLocalFileQuietly(
  uri: string | null | undefined
): Promise<void> {
  if (!isLocalFileUri(uri)) return;
  try {
    await FileSystem.deleteAsync(uri, { idempotent: true });
  } catch {
    // Cleanup must never turn a usable measurement into an error.
  }
}

export async function deleteLocalFilesQuietly(
  uris: Iterable<string | null | undefined>
): Promise<void> {
  const uniqueUris = Array.from(new Set(Array.from(uris).filter(isLocalFileUri)));
  await Promise.all(uniqueUris.map(deleteLocalFileQuietly));
}
