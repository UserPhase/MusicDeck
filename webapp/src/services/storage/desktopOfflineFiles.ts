import { getDesktopProxyUrl, invokeDesktopCommand, isDesktopRuntime } from "../desktop/desktopRuntime";

export interface DesktopOfflineLocation {
  supported: boolean;
  directory: string | null;
}

export interface DesktopOfflineFile {
  folderId: string;
  fileId: string;
}

async function command<T>(name: string, args?: object): Promise<T> {
  try {
    return await invokeDesktopCommand(name, args) as T;
  } catch (error) {
    throw error instanceof Error ? error : new Error(String(error));
  }
}

export async function desktopOfflineLocation(): Promise<DesktopOfflineLocation | null> {
  if (!isDesktopRuntime()) return null;
  return command("desktop_offline_location");
}

export async function chooseDesktopOfflineLocation(): Promise<DesktopOfflineLocation | null> {
  return command("desktop_choose_offline_location");
}

export function desktopOfflinePlaybackUrl(file: DesktopOfflineFile, contentType?: string): string | null {
  if (!isDesktopRuntime()) return null;
  const proxyUrl = typeof getDesktopProxyUrl === "function" ? getDesktopProxyUrl() : null;
  if (!proxyUrl) return null;
  const base = proxyUrl.replace(/\/+$/, "");
  const query = contentType ? `?type=${encodeURIComponent(contentType)}` : "";
  return `${base}/offline/${encodeURIComponent(file.folderId)}/${encodeURIComponent(file.fileId)}${query}`;
}

export async function writeDesktopOfflineFile(blob: Blob): Promise<DesktopOfflineFile | null> {
  const location = await desktopOfflineLocation();
  if (!location?.directory) return null;
  const proxyUrl = typeof getDesktopProxyUrl === "function" ? getDesktopProxyUrl() : null;
  if (proxyUrl && typeof fetch === "function") {
    const base = proxyUrl.replace(/\/+$/, "");
    const response = await fetch(`${base}/offline/write`, {
      method: "POST",
      body: blob,
    });
    if (response.ok) {
      const file = await response.json() as DesktopOfflineFile;
      if (file?.folderId && file?.fileId) return file;
    } else if (response.status === 413) {
      throw new Error("The offline audio file exceeds the 4 GiB desktop offline limit.");
    }
  }
  const file = await command<DesktopOfflineFile | null>("desktop_write_offline_file", new Uint8Array(await blob.arrayBuffer()));
  if (!file) throw new Error("The offline storage location is unavailable.");
  return file;
}

export async function readDesktopOfflineFile(file: DesktopOfflineFile, contentType: string): Promise<Blob | null> {
  const bytes = await command<ArrayBuffer>("desktop_read_offline_file", { file });
  return bytes.byteLength ? new Blob([bytes], { type: contentType }) : null;
}

export function desktopOfflineFileVersion(file: DesktopOfflineFile): Promise<string | null> {
  return command("desktop_offline_file_version", { file });
}

export async function removeDesktopOfflineFile(file: DesktopOfflineFile): Promise<void> {
  await command("desktop_remove_offline_file", { file });
}
