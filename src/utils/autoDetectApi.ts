const STORAGE_KEY = "splayer_auto_detect_api_key";

// 读取本地保存的服务端自动检测 API Key
export const getAutoDetectApiKey = (): string => {
  try {
    return localStorage.getItem(STORAGE_KEY) || "";
  } catch {
    return "";
  }
};

// 保存服务端自动检测 API Key 到本地存储
export const setAutoDetectApiKey = (key: string): void => {
  try {
    const trimmed = key.trim();
    if (trimmed) localStorage.setItem(STORAGE_KEY, trimmed);
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // 忽略受限环境下的存储异常
  }
};

// 携带鉴权请求头访问 Docker 服务端自动检测接口
export const autoDetectFetch = (path: string, options: RequestInit = {}): Promise<Response> => {
  const apiKey = getAutoDetectApiKey();
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(options.headers as Record<string, string>),
  };
  if (apiKey) headers["X-API-Key"] = apiKey;
  return fetch(`/api/auto-detect${path}`, { ...options, headers });
};
