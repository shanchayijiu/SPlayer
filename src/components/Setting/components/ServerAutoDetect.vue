<!-- 服务端自动检测配置 -->
<template>
  <div class="server-auto-detect">
    <n-card size="small" :bordered="false" class="detect-card">
      <template #header>
        <div class="card-header">
          <SvgIcon name="Cloud" />
          <span>服务端自动检测付费歌曲</span>
        </div>
      </template>
      <template #header-extra>
        <n-switch
          :value="config.enabled"
          :loading="loading"
          :disabled="!isDocker || needsApiKey"
          @update:value="handleToggle"
        />
      </template>

      <n-alert
        v-if="!isDocker"
        title="仅 Docker 部署可用"
        type="warning"
        :bordered="false"
        style="margin-bottom: 12px"
      >
        此功能仅在 Docker 部署环境下可用，请确保已正确部署 Docker 容器。
      </n-alert>

      <n-alert
        v-else-if="needsApiKey"
        title="需要配置服务端 API Key"
        type="info"
        :bordered="false"
        style="margin-bottom: 12px"
      >
        请在下方填写容器环境变量 AUTO_DETECT_API_KEY 或 /data/auto-detect.json 中的 apiKey
        后点击验证。
      </n-alert>

      <n-space vertical :size="12">
        <!-- 状态 -->
        <div v-if="status" class="status-row">
          <n-tag :type="status.enabled ? 'success' : 'default'" size="small">
            {{ status.enabled ? "运行中" : "已停止" }}
          </n-tag>
          <span class="status-text">
            监控 {{ config.playlists.length }} 个歌单，间隔 {{ intervalMinutes }} 分钟
          </span>
        </div>

        <!-- 服务端 API Key -->
        <div class="config-item">
          <label>服务端 API Key</label>
          <n-space :size="8">
            <n-input
              v-model:value="apiKeyInput"
              type="password"
              show-password-on="click"
              placeholder="输入 AUTO_DETECT_API_KEY（仅保存在当前浏览器）"
              style="flex: 1"
              @blur="handleSaveApiKey"
            />
            <n-button @click="handleSaveApiKey" :loading="loading">验证并保存</n-button>
          </n-space>
          <span class="config-hint">
            用于保护云端管理接口，部署到公网或 NAS 时建议通过环境变量 AUTO_DETECT_API_KEY
            指定固定密钥
          </span>
        </div>

        <!-- Cookie -->
        <div class="config-item">
          <label>Cookie</label>
          <n-space :size="8">
            <n-input
              v-model:value="config.cookie"
              type="password"
              show-password-on="click"
              :placeholder="
                hasSavedCookie
                  ? '服务端已保存 Cookie（留空则保持不变，输入新值可覆盖）'
                  : '登录网易云账号后获取 Cookie（MUSIC_U=xxx）'
              "
              style="flex: 1"
              @blur="saveConfig"
            />
            <n-button @click="autoFillCookie" :loading="loading"> 自动填充 </n-button>
          </n-space>
          <span class="config-hint">
            点击“自动填充”从当前登录会话同步；修改其他配置时留空不会清空已保存的 Cookie
          </span>
        </div>

        <!-- 自动上传最低音质 -->
        <div class="config-item">
          <label>自动上传最低音质</label>
          <n-select
            v-model:value="config.quality"
            :options="CLOUD_UPLOAD_QUALITY_OPTIONS"
            style="width: 220px"
            @update:value="saveConfig"
          />
        </div>

        <!-- 检测间隔 -->
        <div class="config-item">
          <label>检测间隔</label>
          <n-input-number
            v-model:value="intervalMinutes"
            :min="5"
            :max="1440"
            :step="5"
            placeholder="30"
            style="width: 160px"
            @update:value="saveConfig"
          >
            <template #suffix>分钟</template>
          </n-input-number>
        </div>

        <!-- 监控歌单 -->
        <div class="config-item">
          <label>监控歌单 ID</label>
          <n-dynamic-input
            v-model:value="config.playlists"
            placeholder="输入歌单 ID"
            :on-create="() => 0"
            @update:value="saveConfig"
          >
            <template #default="{ value, index }">
              <n-input-number
                :value="value"
                :show-button="false"
                placeholder="歌单 ID"
                style="width: 100%"
                @update:value="
                  (v) => {
                    if (v !== null) config.playlists[index] = v;
                  }
                "
              />
            </template>
          </n-dynamic-input>
          <span class="config-hint">
            从歌单页面 URL 中获取 id 参数，例如 https://music.163.com/#/playlist?id=<b>123456</b>
          </span>
        </div>

        <!-- 操作按钮 -->
        <n-space>
          <n-button
            type="primary"
            :loading="detecting"
            :disabled="!config.enabled || (!config.cookie.trim() && !hasSavedCookie) || needsApiKey"
            @click="triggerDetect"
          >
            <template #icon><SvgIcon name="Search" /></template>
            立即检测
          </n-button>
          <n-button @click="loadConfig">
            <template #icon><SvgIcon name="Refresh" /></template>
            刷新状态
          </n-button>
        </n-space>
      </n-space>
    </n-card>
  </div>
</template>

<script setup lang="ts">
import { getCookie } from "@/utils/cookie";
import { autoDetectFetch, getAutoDetectApiKey, setAutoDetectApiKey } from "@/utils/autoDetectApi";
import { CLOUD_UPLOAD_QUALITY_OPTIONS, type CloudUploadQuality } from "@/utils/cloudUploadQuality";

const loading = ref(false);
const detecting = ref(false);
const isDocker = ref(false);
const needsApiKey = ref(false);
const hasSavedCookie = ref(false);
const apiKeyInput = ref(getAutoDetectApiKey());

const config = reactive({
  enabled: false,
  cookie: "",
  playlists: [] as number[],
  interval: 1800000,
  quality: "exhigh" as CloudUploadQuality,
});

const status = ref<{
  enabled: boolean;
  isDetecting: boolean;
} | null>(null);

const intervalMinutes = computed({
  get: () => Math.round(config.interval / 60000),
  set: (v: number) => {
    config.interval = (v || 30) * 60000;
  },
});

// 保存 API Key 并重新拉取配置
const handleSaveApiKey = async () => {
  setAutoDetectApiKey(apiKeyInput.value);
  await loadConfig();
};

// 从当前登录会话自动填充 Cookie
const autoFillCookie = () => {
  const musicU = getCookie("MUSIC_U");
  if (!musicU) {
    window.$message.warning("未检测到登录状态，请先登录网易云账号");
    return;
  }
  const csrf = getCookie("__csrf") || "";
  const nmtid = getCookie("NMTID") || "";
  config.cookie = `MUSIC_U=${musicU}; __csrf=${csrf}; NMTID=${nmtid}; os=pc;`;
  window.$message.success("已从当前会话填充 Cookie");
  saveConfig();
};

// 加载配置
const loadConfig = async () => {
  loading.value = true;
  try {
    const [configRes, statusRes] = await Promise.allSettled([
      autoDetectFetch("/config"),
      autoDetectFetch("/status"),
    ]);

    if (statusRes.status === "fulfilled" && statusRes.value.ok) {
      const data = await statusRes.value.json();
      if (data.code === 200) {
        status.value = data.data;
        isDocker.value = true;
      }
    }

    if (configRes.status === "fulfilled") {
      if (configRes.value.status === 401) {
        isDocker.value = true;
        needsApiKey.value = true;
        return;
      }
      const data = await configRes.value.json();
      if (data.code === 200) {
        config.enabled = data.data.enabled ?? false;
        config.playlists = data.data.playlists ?? [];
        config.interval = data.data.interval ?? 1800000;
        config.quality = data.data.quality ?? "exhigh";
        hasSavedCookie.value = Boolean(data.data.hasCookie);
        isDocker.value = true;
        needsApiKey.value = false;
      }
    }
  } catch {
    isDocker.value = false;
  } finally {
    loading.value = false;
  }
};

// 保存配置（未输入新 Cookie 时不发送空字符串，避免清空已保存凭证）
const saveConfig = useDebounceFn(async () => {
  if (needsApiKey.value) return;
  try {
    const payload: Record<string, unknown> = {
      enabled: config.enabled,
      playlists: config.playlists.filter((id) => id > 0),
      interval: config.interval,
      quality: config.quality,
    };
    if (config.cookie.trim()) {
      payload.cookie = config.cookie.trim();
    }
    const res = await autoDetectFetch("/config", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    if (res.status === 401) {
      needsApiKey.value = true;
      window.$message.warning("API Key 无效或未填写，请先验证");
      return;
    }
    const data = await res.json();
    if (data.code === 200) {
      if (config.cookie.trim()) {
        hasSavedCookie.value = true;
        config.cookie = "";
      }
      window.$message.success("配置已保存");
    } else {
      window.$message.error(data.message || "保存失败");
    }
    await loadConfig();
  } catch {
    window.$message.error("保存失败，请检查服务是否运行");
  }
}, 500);

// 开关
const handleToggle = async (val: boolean) => {
  config.enabled = val;
  await saveConfig();
};

// 手动触发检测
const triggerDetect = async () => {
  detecting.value = true;
  try {
    const res = await autoDetectFetch("/detect", { method: "POST" });
    if (res.status === 401) {
      needsApiKey.value = true;
      window.$message.warning("API Key 无效或未填写，请先验证");
      return;
    }
    const data = await res.json();
    if (data.code === 200) {
      window.$message.success(data.message || "已触发检测");
    } else {
      window.$message.error(data.message || "触发失败");
    }
  } catch {
    window.$message.error("触发失败，请检查服务是否运行");
  } finally {
    detecting.value = false;
  }
};

onMounted(() => {
  loadConfig();
});
</script>

<style lang="scss" scoped>
.server-auto-detect {
  .detect-card {
    background: var(--n-color);
    border-radius: 8px;
  }

  .card-header {
    display: flex;
    align-items: center;
    gap: 8px;
    font-weight: 500;
  }

  .status-row {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 0;
  }

  .status-text {
    font-size: 13px;
    opacity: 0.7;
  }

  .config-item {
    display: flex;
    flex-direction: column;
    gap: 6px;

    label {
      font-weight: 500;
      font-size: 14px;
    }
  }

  .config-hint {
    font-size: 12px;
    opacity: 0.5;
    line-height: 1.4;
  }
}
</style>
