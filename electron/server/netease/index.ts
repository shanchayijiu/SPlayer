import { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { pathCase } from "change-case";
import { serverLog } from "../../main/logger";
import { useStore } from "../../main/store";
import { defaultAMLLDbServer } from "../../main/utils/config";
import { ensureNcmConfig, NON_API_EXPORTS } from "./ncm-config";
import NeteaseCloudMusicApi from "@neteasecloudmusicapienhanced/api";

type MultipartRequest = FastifyRequest & {
  isMultipart?: () => boolean;
  file?: () => Promise<{
    fieldname: string;
    filename: string;
    mimetype: string;
    fields: Record<string, unknown>;
    toBuffer: () => Promise<Buffer>;
  }>;
};

const getMultipartFieldValue = (field: unknown) => {
  if (Array.isArray(field)) return getMultipartFieldValue(field[0]);
  if (typeof field === "object" && field && "value" in field) {
    return (field as { value: unknown }).value;
  }
  return field;
};

const getRequestBody = async (req: FastifyRequest): Promise<Record<string, unknown>> => {
  const multipartReq = req as MultipartRequest;
  if (!multipartReq.isMultipart?.()) return (req.body as Record<string, unknown>) ?? {};

  const body: Record<string, unknown> = {};
  const upload = await multipartReq.file?.();
  if (!upload) return body;

  Object.entries(upload.fields ?? {}).forEach(([key, value]) => {
    if (key !== upload.fieldname) body[key] = getMultipartFieldValue(value);
  });

  body[upload.fieldname] = {
    name: upload.filename,
    data: await upload.toBuffer(),
    mimetype: upload.mimetype,
  };

  return body;
};

// 初始化 NcmAPI
export const initNcmAPI = async (fastify: FastifyInstance) => {
  // 预热配置
  void ensureNcmConfig();

  // 主信息
  fastify.get("/netease", (_, reply) => {
    reply.send({
      name: "@neteaseapireborn/api",
      description: "网易云音乐 API Enhanced",
      author: "@MoeFurina",
      license: "MIT",
      url: "https://github.com/NeteaseCloudMusicApiEnhanced/api-enhanced",
    });
  });

  // 动态路由处理函数
  const dynamicHandler = async (req: FastifyRequest, reply: FastifyReply) => {
    const { "*": requestPath } = req.params as { "*": string };

    // 将 path-case 转回 camelCase 或直接匹配下划线路由
    const routerName = Object.keys(NeteaseCloudMusicApi).find((key) => {
      // 排除包的服务层导出
      if (NON_API_EXPORTS.has(key)) return false;
      // 跳过非函数属性
      if (typeof (NeteaseCloudMusicApi as Record<string, unknown>)[key] !== "function")
        return false;
      // 匹配 path-case 格式
      return pathCase(key) === requestPath || key === requestPath;
    });

    if (!routerName) {
      return reply.status(404).send({ error: "API not found" });
    }

    const neteaseApi = (
      NeteaseCloudMusicApi as unknown as Record<string, (params: unknown) => Promise<any>>
    )[routerName];
    serverLog.log("🌐 Request NcmAPI:", requestPath);

    // 等待 xeapi 公钥等配置就绪
    await ensureNcmConfig();

    try {
      const query = req.query as Record<string, unknown>;
      const body = await getRequestBody(req);
      const result = await neteaseApi({
        ...query,
        ...body,
        cookie: body.cookie ?? query.cookie ?? req.cookies,
      });
      return reply.send(result.body);
    } catch (error: unknown) {
      const err =
        typeof error === "object" && error
          ? (error as { status?: number; body?: { code?: number; msg?: string }; message?: string })
          : undefined;
      const message = typeof err?.body?.msg === "string" ? err.body.msg : "";
      const duplicateArchiveFailure =
        requestPath === "cloud" &&
        err?.body?.code === 404 &&
        /uploadStatus:\s*9\b/.test(message) &&
        /objectKey:\s*null\b/i.test(message);

      // 上游异常可能包含Cookie、加密参数和音频URL，不能整对象写日志
      serverLog.error("❌ NcmAPI 请求失败", {
        route: requestPath,
        status: err?.status,
        code: err?.body?.code,
        duplicateArchiveFailure,
      });
      if (duplicateArchiveFailure) {
        return reply.status(409).send({
          code: 409,
          errorCode: "CLOUD_DEDUP_ARCHIVE_FAILED",
          message: "网易云服务器已有相同音频，但云盘归档失败",
        });
      }
      if (requestPath === "cloud" || requestPath === "cloud/import") {
        const status = err?.status === 301 || err?.status === 400 ? err.status : 500;
        return reply.status(status).send({
          code: err?.body?.code ?? status,
          message:
            status === 301
              ? "网易云登录已失效"
              : requestPath === "cloud/import"
                ? "网易云云盘秒传失败"
                : "网易云云盘上传失败",
        });
      }
      if (err) {
        if ([400, 301].includes(err.status ?? 0)) {
          return reply.status(err.status!).send(err.body);
        }
        return reply.status(500).send(err.body || { error: "Internal Server Error" });
      }
      return reply.status(500).send({ error: "Internal Server Error" });
    }
  };

  // 注册动态通配符路由
  fastify.get("/netease/*", dynamicHandler);
  fastify.post("/netease/*", dynamicHandler);

  // 获取 TTML 歌词
  fastify.get(
    "/netease/lyric/ttml",
    async (req: FastifyRequest<{ Querystring: { id: string } }>, reply: FastifyReply) => {
      const { id } = req.query;
      if (!id) {
        return reply.status(400).send({ error: "id is required" });
      }
      const store = useStore();
      const server = store.get("amllDbServer") ?? defaultAMLLDbServer;
      const url = server.replace("%s", String(id));
      try {
        const response = await fetch(url);
        if (response.status !== 200) {
          return reply.send(null);
        }
        const data = await response.text();
        return reply.send(data);
      } catch (error) {
        serverLog.error("❌ TTML Lyric Fetch Error:", error);
        return reply.send(null);
      }
    },
  );

  serverLog.info("🌐 Register NcmAPI successfully");
};
