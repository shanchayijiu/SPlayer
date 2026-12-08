import { isIP } from "node:net";
import { Readable } from "node:stream";
import type { Agent } from "undici";
import { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import type { SongUrlResult } from "./unblock";
import { serverLog } from "../../main/logger";
import axios from "axios";
import getKuwoSongUrl from "./kuwo";
import getBodianSongUrl from "./bodian";
import { getSuyinSongUrl } from "./suyin";
import { getJerrySongUrl } from "./jerry";
import { getWzapiSongUrl } from "./wzapi";
import { getOdysphereSongUrl } from "./odysphere";
import { getByfunsSongUrl } from "./byfuns";
import { getKugouSongUrl, getQQSongUrl, getMiguSongUrl } from "./extra-sources";
import { verifyRemoteAudioFingerprint } from "./verify";
import { isPublicAudioAddress, MAX_AUDIO_BYTES, publicAudioAgent } from "./fingerprint";
import { takeVerifiedUploadAudio } from "./verified-upload-audio";
import type { SongMatchInfo } from "./unblock";

/**
 * 直接获取 网易云云盘 链接
 * Thank @939163156
 * Power by GD音乐台(music.gdstudio.xyz)
 */
const getNeteaseSongUrl = async (
  id: number | string,
  match: SongMatchInfo,
): Promise<SongUrlResult> => {
  try {
    if (!id) return { code: 404, url: null };
    const baseUrl = "https://music-api.gdstudio.xyz/api.php";
    const result = await axios.get(baseUrl, {
      params: { types: "url", id },
      signal: match.signal,
    });
    const songUrl = result.data.url;
    if (!songUrl) return { code: 404, url: null };
    return await verifyRemoteAudioFingerprint(songUrl, match);
  } catch (error) {
    if (match.signal?.aborted) return { code: 404, url: null };
    const message = error instanceof Error ? error.message : String(error);
    serverLog.warn(`[Unlock] GD音乐台 ${id} 不可用：${message}`);
    return { code: 404, url: null };
  }
};

// 初始化 UnblockAPI
export const initUnblockAPI = async (fastify: FastifyInstance) => {
  // 主信息
  fastify.get("/unblock", (_, reply) => {
    reply.send({
      name: "UnblockAPI",
      description: "SPlayer UnblockAPI service",
      author: "@imsyy",
      content:
        "部分接口采用 @939163156 by GD音乐台(music.gdstudio.xyz)，仅供本人学习使用，不可传播下载内容，不可用于商业用途。",
    });
  });
  // Web 端音频流代理：兼容浏览器打开本地 25884 服务，带 SSRF 防护与已验证音频复用
  fastify.get(
    "/unblock/stream",
    async (
      req: FastifyRequest<{
        Querystring: { url?: string; token?: string; songId?: string; sha256?: string };
      }>,
      reply: FastifyReply,
    ) => {
      const { url: targetUrl, token, songId, sha256 } = req.query;
      // 优先一次性复用服务端已通过校验的内存音频字节，避免二次下载
      if (token && songId && sha256) {
        const cached = takeVerifiedUploadAudio(token, Number(songId), sha256);
        if (cached) {
          reply.header("content-type", "application/octet-stream");
          reply.header("content-length", String(cached.byteLength));
          return reply.send(cached);
        }
      }
      if (!targetUrl) {
        return reply.status(400).send({ error: "missing url parameter" });
      }
      try {
        let next = targetUrl;
        let upstream: Response | null = null;
        for (let hop = 0; hop < 5; hop++) {
          const parsed = new URL(next);
          const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
          if (
            !["http:", "https:"].includes(parsed.protocol) ||
            host === "localhost" ||
            host.endsWith(".localhost") ||
            (isIP(host) && !isPublicAudioAddress(host))
          ) {
            return reply.status(403).send({ error: "forbidden target url" });
          }
          const referer = /(^|\.)kugou\.com$/.test(host)
            ? "https://www.kugou.com/"
            : /(^|\.)kuwo\.cn$/.test(host)
              ? "https://www.kuwo.cn/"
              : /(^|\.)(qq\.com|tencent\.com)$/.test(host)
                ? "https://y.qq.com/"
                : /(^|\.)migu\.cn$/.test(host)
                  ? "https://music.migu.cn/"
                  : /(^|\.)(126\.net|163\.com)$/.test(host)
                    ? "https://music.163.com/"
                    : undefined;
          const headers: Record<string, string> = {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/122.0 Safari/537.36",
            Accept: "*/*",
            ...(referer ? { Referer: referer } : {}),
          };
          if (typeof req.headers.range === "string") headers.Range = req.headers.range;
          upstream = await fetch(next, {
            dispatcher: publicAudioAgent,
            redirect: "manual",
            headers,
            signal: AbortSignal.timeout(60000),
          } as RequestInit & { dispatcher: Agent });
          if (upstream.status >= 300 && upstream.status < 400) {
            const loc = upstream.headers.get("location");
            await upstream.body?.cancel().catch(() => {});
            if (!loc) return reply.status(502).send({ error: "invalid upstream redirect" });
            next = new URL(loc, next).toString();
            upstream = null;
            continue;
          }
          break;
        }
        if (!upstream || !upstream.body) {
          return reply.status(502).send({ error: "too many redirects" });
        }
        if (!upstream.ok && upstream.status !== 206) {
          await upstream.body.cancel().catch(() => {});
          return reply.status(upstream.status).send({ error: `upstream ${upstream.status}` });
        }
        const contentType = upstream.headers.get("content-type") || "audio/mpeg";
        if (/text\/html|application\/json/i.test(contentType)) {
          await upstream.body.cancel().catch(() => {});
          return reply.status(502).send({ error: "upstream non-audio content" });
        }
        const contentLength = Number(upstream.headers.get("content-length") || 0);
        if (contentLength > MAX_AUDIO_BYTES) {
          await upstream.body.cancel().catch(() => {});
          return reply.status(413).send({ error: "upstream audio too large" });
        }
        reply.code(upstream.status);
        reply.header("content-type", contentType);
        reply.header("cache-control", "public, max-age=3600");
        if (contentLength > 0) reply.header("content-length", String(contentLength));
        const contentRange = upstream.headers.get("content-range");
        if (contentRange) reply.header("content-range", contentRange);
        const acceptRanges = upstream.headers.get("accept-ranges");
        if (acceptRanges) reply.header("accept-ranges", acceptRanges);
        return reply.send(Readable.fromWeb(upstream.body as never));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const cause = (error as { cause?: { message?: string } })?.cause?.message || "";
        if (message.includes("本地网络") || cause.includes("本地网络")) {
          return reply.status(403).send({ error: "forbidden target url" });
        }
        serverLog.warn(`[Unlock] 流代理失败：${message}`);
        return reply.status(502).send({ error: "stream proxy failed" });
      }
    },
  );
  // netease
  fastify.get(
    "/unblock/netease",
    async (
      req: FastifyRequest<{ Querystring: { [key: string]: string } }>,
      reply: FastifyReply,
    ) => {
      const { id } = req.query;
      const result = await getNeteaseSongUrl(id, buildMatchInfo(req.query, reply));
      return reply.send(result);
    },
  );
  // 构造匹配信息（fallback 用 lastIndexOf 兼容歌名含连字符的情况）
  const buildMatchInfo = (query: { [key: string]: string }, reply: FastifyReply): SongMatchInfo => {
    const cancellation = new AbortController();
    // request.raw 的 close 也可能表示正常读取请求结束；必须观察响应端提前关闭。
    reply.raw.once("close", () => {
      if (!reply.raw.writableFinished) {
        cancellation.abort();
        serverLog.info(`[Unlock] 客户端停止等待歌曲 ${Number(query.id)} 的候选音源`);
      }
    });
    let songName = query.songName || "";
    let artist = query.artist || "";
    if (!songName && query.keyword) {
      const lastIdx = query.keyword.lastIndexOf("-");
      if (lastIdx > 0) {
        songName = query.keyword.slice(0, lastIdx).trim();
        artist = artist || query.keyword.slice(lastIdx + 1).trim();
      } else {
        songName = query.keyword.trim();
      }
    }
    return {
      id: Number(query.id),
      durationMs: Number(query.durationMs),
      keyword: query.keyword || "",
      songName,
      artist,
      signal: cancellation.signal,
      // 普通播放器不提供此可选参数，保留原来的选源逻辑
      preferredQuality: ["standard", "exhigh", "lossless"].includes(query.preferredQuality)
        ? (query.preferredQuality as SongMatchInfo["preferredQuality"])
        : undefined,
    };
  };
  // kuwo
  fastify.get(
    "/unblock/kuwo",
    async (
      req: FastifyRequest<{ Querystring: { [key: string]: string } }>,
      reply: FastifyReply,
    ) => {
      const result = await getKuwoSongUrl(buildMatchInfo(req.query, reply));
      return reply.send(result);
    },
  );
  // bodian
  fastify.get(
    "/unblock/bodian",
    async (
      req: FastifyRequest<{ Querystring: { [key: string]: string } }>,
      reply: FastifyReply,
    ) => {
      const result = await getBodianSongUrl(buildMatchInfo(req.query, reply));
      return reply.send(result);
    },
  );
  fastify.get(
    "/unblock/suyin",
    async (req: FastifyRequest<{ Querystring: { [key: string]: string } }>, reply: FastifyReply) =>
      reply.send(await getSuyinSongUrl(buildMatchInfo(req.query, reply))),
  );
  fastify.get(
    "/unblock/jerry",
    async (req: FastifyRequest<{ Querystring: { [key: string]: string } }>, reply: FastifyReply) =>
      reply.send(await getJerrySongUrl(buildMatchInfo(req.query, reply))),
  );
  fastify.get(
    "/unblock/wzapi",
    async (req: FastifyRequest<{ Querystring: { [key: string]: string } }>, reply: FastifyReply) =>
      reply.send(await getWzapiSongUrl(buildMatchInfo(req.query, reply))),
  );
  fastify.get(
    "/unblock/odysphere",
    async (req: FastifyRequest<{ Querystring: { [key: string]: string } }>, reply: FastifyReply) =>
      reply.send(await getOdysphereSongUrl(buildMatchInfo(req.query, reply))),
  );
  fastify.get(
    "/unblock/byfuns",
    async (req: FastifyRequest<{ Querystring: { [key: string]: string } }>, reply: FastifyReply) =>
      reply.send(await getByfunsSongUrl(buildMatchInfo(req.query, reply))),
  );
  // 设置中的每个已启用音源都必须有对应桌面接口
  fastify.get(
    "/unblock/kugou",
    async (req: FastifyRequest<{ Querystring: { [key: string]: string } }>, reply: FastifyReply) =>
      reply.send(await getKugouSongUrl(buildMatchInfo(req.query, reply))),
  );
  fastify.get(
    "/unblock/qq",
    async (req: FastifyRequest<{ Querystring: { [key: string]: string } }>, reply: FastifyReply) =>
      reply.send(await getQQSongUrl(buildMatchInfo(req.query, reply))),
  );
  fastify.get(
    "/unblock/migu",
    async (req: FastifyRequest<{ Querystring: { [key: string]: string } }>, reply: FastifyReply) =>
      reply.send(await getMiguSongUrl(buildMatchInfo(req.query, reply))),
  );
  serverLog.info("🌐 Register UnblockAPI successfully");
};
