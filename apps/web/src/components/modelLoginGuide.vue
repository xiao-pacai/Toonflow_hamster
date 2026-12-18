<template>
  <div class="modelLoginGuide">
    <span>请在设置中启用本地模型或添加供应商。</span>
    <el-button type="primary" size="small" @click.stop="openModels">配置模型</el-button>
  </div>
</template>

<script setup lang="ts">
import { inject } from "vue";

const emit = defineEmits<{ login: [] }>();
const openSettingsPanel = inject<(id: string) => void>("openSettingsPanel");

function openModels() {
  emit("login");
  openSettingsPanel?.("languageModel");
}
</script>

<style lang="scss" scoped>
.modelLoginGuide {
  display: grid;
  justify-items: center;
  gap: 12px;
  padding: 16px;
  color: var(--el-text-color-secondary);
  font-size: 13px;
  line-height: 1.5;
  text-align: center;
  white-space: normal;
}
</style>
