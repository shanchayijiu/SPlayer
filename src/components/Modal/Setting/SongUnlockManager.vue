<template>
  <div class="song-unlock-manager">
    <n-alert title="免责声明" type="info">
      本功能仅作为测试使用，资源来自网络，若侵犯到您的权益，请及时联系我们删除
    </n-alert>
    <n-card class="quality-card">
      <div class="quality-row">
        <n-text strong>手动导入云盘音质</n-text>
        <n-select
          v-model:value="settingStore.cloudUploadQuality"
          :options="CLOUD_UPLOAD_QUALITY_OPTIONS"
          style="width: 220px"
        />
      </div>
      <n-text depth="3" class="quality-help">
        默认高品质。仅选择真实达到该音质的完整音频；无符合要求的音源时停止上传，不会通过转换格式伪造音质。播放和自动上传不受影响。
      </n-text>
    </n-card>
    <div ref="sortableRef" class="sortable-list">
      <n-card
        v-for="item in settingStore.songUnlockServer"
        :key="item.key"
        :content-style="{
          display: 'flex',
          alignItems: 'center',
          gap: '12px',
          padding: '16px',
        }"
        class="sortable-item"
      >
        <SvgIcon :depth="3" name="Menu" />
        <n-text class="name">{{ item.key }}</n-text>
        <n-switch v-model:value="item.enabled" :round="false" />
      </n-card>
    </div>
  </div>
</template>

<script setup lang="ts">
import { useSettingStore } from "@/stores";
import { CLOUD_UPLOAD_QUALITY_OPTIONS } from "@/utils/cloudUploadQuality";
import { useSortable } from "@vueuse/integrations/useSortable";
import type { Options } from "sortablejs";

const settingStore = useSettingStore();

const sortableRef = ref<HTMLElement | null>(null);

// 拖拽
useSortable(sortableRef, settingStore.songUnlockServer, {
  animation: 150,
  handle: ".n-icon",
} as Options);
</script>

<style scoped lang="scss">
.quality-card {
  margin-top: 12px;
  .quality-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
  }
  .quality-help {
    display: block;
    margin-top: 8px;
    line-height: 1.5;
  }
}
.sortable-list {
  margin-top: 12px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  .sortable-item {
    border-radius: 8px;
    .n-icon {
      font-size: 16px;
      cursor: move;
    }
    .name {
      font-size: 16px;
      line-height: normal;
    }
    .n-switch {
      margin-left: auto;
    }
  }
}
</style>
