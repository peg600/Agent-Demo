<script setup lang="ts">
import { RouterLink, RouterView } from 'vue-router';
</script>

<template>
  <a class="skip-link" href="#page-content">跳到主要内容</a>
  <header class="site-header">
    <RouterLink to="/" class="brand">
      <span class="brand-mark" aria-hidden="true">嘉</span><span>嘉德智能客服</span>
    </RouterLink>
  </header>
  <div id="page-content" tabindex="-1"><RouterView /></div>
</template>
