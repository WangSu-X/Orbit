<script setup lang="ts">
import { avatarSource, isPresetAvatar } from '../assets/avatars';

defineProps<{ avatar: string }>();
</script>

<template>
  <img class="avatar-image" :class="{ 'avatar-image--pixel': isPresetAvatar(avatar) }"
    :src="avatarSource(avatar)" alt="" draggable="false" />
</template>
