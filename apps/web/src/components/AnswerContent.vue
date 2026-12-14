<script setup lang="ts">
import { RouterLink } from 'vue-router';
import { splitAnswerLinks } from '../composables/answerLinks.js';
defineProps<{ content: string }>();
</script>

<template>
  <template v-for="(part, index) in splitAnswerLinks(content)" :key="index">
    <RouterLink v-if="part.kind === 'session'" :to="part.path">查看专场详情</RouterLink>
    <a v-else-if="part.kind === 'lot'" :href="part.href" target="_blank" rel="noopener noreferrer"
      >查看官网拍品详情（图录号 {{ part.itemCode }}）</a
    >
    <template v-else>{{ part.text }}</template>
  </template>
</template>
