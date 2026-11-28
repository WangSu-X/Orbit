<script setup lang="ts">
import { Check, Upload } from 'lucide-vue-next';
import { ref } from 'vue';

import AgentAvatar from './AgentAvatar.vue';
import { avatarGroups } from '../assets/avatars';

const props = defineProps<{ avatar: string }>();
const emit = defineEmits<{ save: [avatar: string]; cancel: [] }>();
const selected = ref(props.avatar);
const uploadError = ref('');
const isUploading = ref(false);

async function uploadAvatar(event: Event) {
  const input = event.currentTarget as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file || isUploading.value) return;
  uploadError.value = '';
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 4 * 1024 * 1024) {
    uploadError.value = '请选择 4 MB 以内的 PNG、JPEG 或 WebP 图片。';
    return;
  }

  isUploading.value = true;
  try {
    const bitmap = await createImageBitmap(file);
    try {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 96;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('无法处理图片。');
      const edge = Math.min(bitmap.width, bitmap.height);
      context.drawImage(bitmap, (bitmap.width - edge) / 2, (bitmap.height - edge) / 2, edge, edge, 0, 0, 96, 96);
      selected.value = canvas.toDataURL('image/png');
    } finally {
      bitmap.close();
    }
  } catch {
    uploadError.value = '无法读取这张图片，请选择另一张。';
  } finally {
    isUploading.value = false;
  }
}
</script>

<template>
  <div class="avatar-picker">
    <div class="avatar-picker-toolbar">
      <span class="avatar-preview" role="img" aria-label="头像预览"><AgentAvatar :avatar="selected" /></span>
      <label class="avatar-upload">
        <input class="sr-only" type="file" accept="image/png,image/jpeg,image/webp"
          :disabled="isUploading" aria-label="上传头像" @change="uploadAvatar" />
        <Upload :size="17" aria-hidden="true" />
        <span>上传头像</span>
      </label>
    </div>
    <p v-if="uploadError" class="form-error" role="alert">{{ uploadError }}</p>
    <div class="avatar-groups">
      <section v-for="group in avatarGroups" :key="group.label" class="avatar-group" :aria-label="group.label">
        <h3>{{ group.label }}</h3>
        <div class="avatar-options">
          <button v-for="option in group.options" :key="option.id" type="button" class="avatar-option"
            :aria-pressed="selected === option.id" :aria-label="option.name" :title="option.name"
            :disabled="isUploading" @click="selected = option.id; uploadError = ''">
            <AgentAvatar :avatar="option.id" />
            <span v-if="selected === option.id" class="avatar-option-check"><Check :size="10" /></span>
          </button>
        </div>
      </section>
    </div>
    <div class="dialog-actions">
      <button type="button" class="secondary" @click="emit('cancel')">取消</button>
      <button type="button" class="primary" :disabled="isUploading" @click="emit('save', selected)">保存头像</button>
    </div>
  </div>
</template>
