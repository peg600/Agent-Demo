<script setup lang="ts">
import { ref, watch } from 'vue';
import type { Clarification, ClarificationChoiceRequest } from '@gard/contracts';

const props = defineProps<{
  item: Clarification;
  disabled: boolean;
  pending: ClarificationChoiceRequest | null;
  hasForm: boolean;
}>();
const emit = defineEmits<{ choose: [item: Clarification, choiceId: string] }>();
const expired = ref(false);
watch(
  () => props.item.expiresAt,
  (expiresAt, _, onCleanup) => {
    const remaining = Date.parse(expiresAt) - Date.now();
    expired.value = remaining <= 0;
    if (!expired.value) {
      const timer = setTimeout(() => (expired.value = true), remaining);
      onCleanup(() => clearTimeout(timer));
    }
  },
  { immediate: true },
);
</script>

<template>
  <section class="clarification" aria-label="选择查询对象">
    <strong>{{ item.question }}</strong>
    <span v-if="expired" role="status">选项已过期，请重新提问。</span>
    <template v-else>
      <span v-if="hasForm">选择后只继续这条查询，预约草稿保持不变。</span>
      <div class="choices">
        <button
          v-for="choice in item.choices"
          :key="choice.id"
          type="button"
          class="secondary"
          :disabled="disabled || !!pending"
          @click="emit('choose', item, choice.id)"
        >
          {{ choice.label }}
          <span v-if="pending?.choiceId === choice.id" role="status"> · 查询中…</span>
        </button>
      </div>
    </template>
  </section>
</template>

<style scoped>
.clarification {
  display: grid;
  gap: 8px;
  margin-top: 16px;
  padding-top: 14px;
  border-top: 1px solid var(--line);
  line-height: 1.6;
  overflow-wrap: anywhere;
}
.clarification > span {
  color: var(--muted);
  font-size: 14px;
}
.choices {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.choices button {
  min-width: 0;
  max-width: 100%;
  text-align: left;
  line-height: 1.5;
  padding: 10px 14px;
}
.choices button:not(:hover) {
  background: #fffdf9;
}
</style>
