/** 手动上传至云盘的最低实际音质要求（不会对音频重新编码或伪造音质） */
export type CloudUploadQuality = "standard" | "exhigh" | "lossless";

export const CLOUD_UPLOAD_QUALITY_OPTIONS: { label: string; value: CloudUploadQuality }[] = [
  { label: "标准（≥112kbps）", value: "standard" },
  { label: "高品质（≥256kbps）", value: "exhigh" },
  { label: "无损（FLAC / PCM）", value: "lossless" },
];

/** bitrate 可能为VBR平均值，不能单靠文件扩展名或API声明的品质。 */
export const meetsCloudUploadQuality = (
  format: { bitrate?: number; lossless?: boolean; container?: string },
  requested: CloudUploadQuality,
): boolean => {
  const container = String(format.container || "").toLowerCase();
  const lossless = format.lossless === true || container.includes("flac");
  if (requested === "lossless") return lossless;
  if (lossless) return true;
  const bitrate = Number(format.bitrate);
  if (!Number.isFinite(bitrate)) return false;
  return bitrate >= (requested === "exhigh" ? 256_000 : 112_000);
};
