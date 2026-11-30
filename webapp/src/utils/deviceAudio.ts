import { getStreamUrl } from "../api/musicdeck";

const rates = ["128", "192", "256", "320"];

export function normalizeDownloadQuality(quality?: string) {
  const value = String(quality ?? "").trim().toLowerCase();
  if (["original", "lossless", "raw", "auto"].includes(value)) return "lossless";
  const rate = rates.find((candidate) => value === candidate || value === `${candidate}kbps`);
  // Keep the stored value used by earlier versions for original-file downloads.
  return `${rate ?? "320"}kbps`;
}

export function getDeviceDownloadUrl(trackId: string | number, quality?: string) {
  const profile = normalizeDownloadQuality(quality);
  return getStreamUrl(trackId, null, profile === "lossless" ? "original" : profile.replace("kbps", ""), true);
}

export function downloadQualityLabel(quality?: string) {
  const profile = normalizeDownloadQuality(quality);
  return profile === "lossless" ? "Original file" : `Up to ${profile.replace("kbps", " kbps")}`;
}

export interface DeviceSourceAudio {
  codec?: string;
  container?: string;
  bitrateKbps?: number;
  sampleRateHz?: number;
  bitDepth?: number;
}

export type DeviceAudioProcessing = "original" | "transcode-requested";

export function deviceAudioFromHeaders(headers?: Headers) {
  const mode = headers?.get("x-musicdeck-download-mode");
  const processing: DeviceAudioProcessing | undefined = mode === "original" || mode === "transcode-requested" ? mode : undefined;
  let sourceAudio: DeviceSourceAudio | undefined;
  const raw = headers?.get("x-musicdeck-source-audio");
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) sourceAudio = parsed;
    } catch { /* Old servers and proxies may omit the diagnostic. */ }
  }
  const bitrate = processing === "original" && typeof sourceAudio?.bitrateKbps === "number" && sourceAudio.bitrateKbps > 0
    ? sourceAudio.bitrateKbps : null;
  return { bitrate, processing, sourceAudio };
}
