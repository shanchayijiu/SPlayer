import { createWriteStream } from "node:fs";
import { isIP } from "node:net";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Agent } from "undici";
import { isPublicAudioAddress, publicAudioAgent } from "../../server/unblock/fingerprint";

const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;
const MAX_REDIRECTS = 5;

export type DownloadProgress = {
  percent: number;
  transferredBytes: number;
  totalBytes: number;
};

/**
 * Rust 工具链/原生模块缺失时的保底下载器。流式写入临时文件，不在内存积累整曲。
 * 复用公网 DNS 固定校验防 SSRF，只负责音频字节和进度，不替代原生标签写入。
 */
export const downloadAudioWithoutNative = async (
  url: string,
  targetPath: string,
  onProgress: (progress: DownloadProgress) => void,
  signal: AbortSignal,
  referer?: string,
  request: typeof fetch = fetch,
): Promise<void> => {
  let next = url;
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    const parsed = new URL(next);
    const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (
      !["http:", "https:"].includes(parsed.protocol) ||
      parsed.username ||
      parsed.password ||
      host === "localhost" ||
      host.endsWith(".localhost") ||
      (isIP(host) && !isPublicAudioAddress(host))
    ) {
      throw new Error("拒绝下载本地网络或非法音源地址");
    }

    const fetchOptions: RequestInit & { dispatcher?: Agent } = {
      redirect: "manual",
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/122.0 Safari/537.36",
        ...(referer ? { Referer: referer } : {}),
      },
      signal,
      ...(request === fetch ? { dispatcher: publicAudioAgent } : {}),
    };
    const response = await request(next, fetchOptions);
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) throw new Error("音源跳转缺少地址");
      next = new URL(location, next).toString();
      await response.body?.cancel().catch(() => {});
      continue;
    }
    if (!response.ok || !response.body) throw new Error("音源 HTTP " + response.status);
    const type = response.headers.get("content-type") || "";
    if (/text\/html|application\/json/i.test(type)) throw new Error("下载结果不是音频文件");

    const lengthHeader = response.headers.get("content-length");
    const expected = lengthHeader ? Number(lengthHeader) : 0;
    if (expected > MAX_DOWNLOAD_BYTES) throw new Error("音源文件超过下载大小限制");
    let transferred = 0;
    const progress = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        transferred += chunk.byteLength;
        if (transferred > MAX_DOWNLOAD_BYTES) {
          callback(new Error("音源文件超过下载大小限制"));
          return;
        }
        onProgress({
          percent: expected > 0 ? Math.min(100, (transferred / expected) * 100) : 0,
          transferredBytes: transferred,
          totalBytes: expected,
        });
        callback(null, chunk);
      },
    });
    await pipeline(
      Readable.fromWeb(response.body as never),
      progress,
      createWriteStream(targetPath),
      {
        signal,
      },
    );
    if (expected > 0 && transferred !== expected) throw new Error("音频下载长度不完整");
    if (transferred === 0) throw new Error("音频文件为空");
    onProgress({ percent: 100, transferredBytes: transferred, totalBytes: transferred });
    return;
  }
  throw new Error("音源跳转次数过多");
};
