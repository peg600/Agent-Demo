<script setup lang="ts">
import { computed, nextTick, ref, onMounted, onBeforeUnmount, watch } from 'vue';
import { RouterLink } from 'vue-router';
import {
  auctionSessionsResponseSchema,
  auctionStatusLabels,
  type AuctionSession,
  type ConsultationPatch,
  type FormDraft,
} from '@gard/contracts';
import { formatDate } from '../composables/useCatalogue.js';

const props = defineProps<{
  draft: FormDraft;
  editable: boolean;
  busy: boolean;
  submitting: boolean;
  error: string;
  notice: string;
}>();
const emit = defineEmits<{
  update: [value: { action: 'update'; fields: ConsultationPatch }];
  confirm: [value: { action: 'confirm'; confirmed: true }];
  cancel: [];
  refresh: [];
}>();

const sessions = ref<AuctionSession[]>([]);
const sessionsLoading = ref(false);
const sessionsError = ref('');
let sessionsRequest: AbortController | undefined;
const nextSessionPage = ref<number | null>(1);
async function loadSessions() {
  const page = nextSessionPage.value;
  if (page === null) return;
  sessionsRequest?.abort();
  const request = new AbortController();
  sessionsRequest = request;
  sessionsLoading.value = true;
  sessionsError.value = '';
  try {
    const response = await fetch(`/api/auction-sessions?page=${page}&pageSize=50&sort=startDesc`, {
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(15000)]),
      credentials: 'same-origin',
    });
    if (!response.ok) throw new Error('Catalogue unavailable');
    const result = auctionSessionsResponseSchema.parse(await response.json());
    if (sessionsRequest !== request || request.signal.aborted) return;
    sessions.value = [
      ...new Map(
        [...sessions.value, ...result.data].map((session) => [session.id, session]),
      ).values(),
    ];
    nextSessionPage.value = result.page * result.pageSize < result.total ? result.page + 1 : null;
  } catch {
    if (sessionsRequest === request && !request.signal.aborted)
      sessionsError.value = '暂时无法读取可咨询的拍场，请重试。';
  } finally {
    if (sessionsRequest === request) sessionsLoading.value = false;
  }
}
onMounted(() => {
  if (!props.draft.receipt && props.draft.status !== 'cancelled') void loadSessions();
});
onBeforeUnmount(() => sessionsRequest?.abort());

const disabled = computed(() => !props.editable || props.busy || props.submitting);
const cancelConfirmation = ref(false);
const cancelButton = ref<HTMLButtonElement>();
const keepDraftButton = ref<HTMLButtonElement>();
watch([() => props.draft.id, () => props.draft.version, () => props.draft.status, disabled], () => {
  cancelConfirmation.value = false;
});

async function askToCancel() {
  cancelConfirmation.value = true;
  await nextTick();
  keepDraftButton.value?.focus();
}

async function keepDraft() {
  cancelConfirmation.value = false;
  await nextTick();
  cancelButton.value?.focus();
}

function confirmCancellation() {
  if (!cancelConfirmation.value || disabled.value) return;
  cancelConfirmation.value = false;
  emit('cancel');
}

const canConfirm = computed(
  () =>
    !disabled.value &&
    props.draft.status === 'ready' &&
    props.draft.fields.consent === true &&
    !props.draft.missing.length,
);
const fieldLabels = {
  name: '称呼',
  contact: '联系方式',
  auctionSessionId: '感兴趣的拍场',
  question: '咨询内容',
  consent: '联系同意',
};
const statusLabels = {
  collecting: '待补充',
  ready: '待确认',
  submitted: '已提交',
  cancelled: '已取消',
};
const sessionName = computed(() => {
  const id = props.draft.fields.auctionSessionId;
  return sessions.value.find((session) => session.id === id)?.title ?? id;
});
const maskedContact = computed(() => {
  const contact = props.draft.fields.contact;
  if (!contact) return null;
  const at = contact.lastIndexOf('@');
  return at > 0 ? `${contact[0]}***${contact.slice(at)}` : `**** ${contact.slice(-4)}`;
});

function chooseAuction(event: Event) {
  const select = event.currentTarget as HTMLSelectElement;
  if (!disabled.value && select.value && select.value !== props.draft.fields.auctionSessionId)
    emit('update', { action: 'update', fields: { auctionSessionId: select.value } });
  select.value = props.draft.fields.auctionSessionId ?? '';
}
</script>

<template>
  <section class="consultation-form" aria-labelledby="consultation-heading">
    <header>
      <h3 id="consultation-heading">参拍咨询预约</h3>
      <span>{{ statusLabels[draft.status] }} · 版本 {{ draft.version }}</span>
    </header>
    <div v-if="draft.receipt" class="receipt" role="status">
      <strong>演示预约已保存</strong>
      <p>回执号：{{ draft.receipt.reference }}</p>
      <p>提交时间：{{ formatDate(draft.receipt.submittedAt) }}</p>
      <p>此回执仅用于本地项目演示。</p>
    </div>
    <p v-else-if="draft.status === 'cancelled'" class="muted" role="status">这份草稿已取消。</p>
    <template v-else>
      <p v-if="draft.missing.length" class="missing">
        待补充：{{ draft.missing.map((field) => fieldLabels[field]).join('、') }}
      </p>
      <p v-if="!editable" class="muted" role="status">正在读取或更新草稿…</p>
      <dl>
        <dt>称呼</dt>
        <dd>{{ draft.fields.name ?? '尚未填写' }}</dd>
        <dt>联系方式</dt>
        <dd>{{ maskedContact ?? '尚未填写' }}</dd>
        <dt>感兴趣的拍场</dt>
        <dd>{{ sessionName ?? '尚未填写' }}</dd>
        <dt>咨询内容</dt>
        <dd>{{ draft.fields.question ?? '尚未填写' }}</dd>
        <dt>联系同意</dt>
        <dd>{{ draft.fields.consent === true ? '已明确同意' : '尚未同意' }}</dd>
      </dl>
      <details :key="draft.id" :open="!draft.fields.auctionSessionId">
        <summary>从目录选择拍场</summary>
        <label for="consultation-session">感兴趣的拍场</label>
        <select
          id="consultation-session"
          :value="draft.fields.auctionSessionId ?? ''"
          :disabled="disabled || sessionsLoading || !sessions.length"
          @change="chooseAuction"
        >
          <option value="" disabled>请选择拍场</option>
          <option
            v-if="
              draft.fields.auctionSessionId &&
              !sessions.some((session) => session.id === draft.fields.auctionSessionId)
            "
            :value="draft.fields.auctionSessionId"
            disabled
          >
            已保存的拍场
          </option>
          <option v-for="session in sessions" :key="session.id" :value="session.id">
            {{ session.title }} · {{ session.city }} · {{ formatDate(session.startsAt) }} ·
            {{
              session.status === 'ended'
                ? '已结束，可预约拍后咨询'
                : auctionStatusLabels[session.status]
            }}
          </option>
        </select>
        <p v-if="sessionsLoading" class="muted" role="status">正在读取拍场…</p>
        <p v-else-if="sessionsError" class="error" role="alert">
          {{ sessionsError }}
          <button type="button" class="secondary" @click="loadSessions">重试</button>
        </p>
        <p v-else-if="!sessions.length" class="muted">当前没有可咨询的拍场。</p>
        <button v-else-if="nextSessionPage" type="button" class="secondary" @click="loadSessions">
          加载更多拍场
        </button>
        <RouterLink to="/sessions" target="_blank" rel="noopener noreferrer"
          >查看拍场详情</RouterLink
        >
      </details>
      <div class="actions">
        <button
          type="button"
          class="secondary"
          :disabled="disabled"
          @click="
            emit('update', { action: 'update', fields: { consent: draft.fields.consent !== true } })
          "
        >
          {{ draft.fields.consent === true ? '撤回联系同意' : '同意使用此联系方式联系我' }}
        </button>
        <button
          type="button"
          :disabled="!canConfirm"
          @click="emit('confirm', { action: 'confirm', confirmed: true })"
        >
          确认提交当前草稿
        </button>
        <button
          v-if="!cancelConfirmation"
          ref="cancelButton"
          type="button"
          class="secondary"
          :disabled="disabled"
          @click="askToCancel"
        >
          取消这份草稿
        </button>
      </div>
      <div
        v-if="cancelConfirmation"
        role="group"
        aria-label="确认取消预约"
        @keydown.esc.stop="keepDraft"
      >
        <p>取消后，这份草稿将无法继续填写。</p>
        <div class="actions">
          <button ref="keepDraftButton" type="button" class="secondary" @click="keepDraft">
            保留草稿
          </button>
          <button type="button" class="secondary" :disabled="disabled" @click="confirmCancellation">
            确认取消草稿
          </button>
        </div>
      </div>
    </template>
    <div v-if="error" class="error" role="alert">
      <p>{{ error }}</p>
      <button type="button" class="secondary" :disabled="submitting" @click="emit('refresh')">
        刷新草稿状态
      </button>
    </div>
    <p v-if="notice" class="notice" role="status">{{ notice }}</p>
  </section>
</template>

<style scoped>
.consultation-form {
  margin: 0 24px 24px;
  padding: 22px;
  border: 1px solid #cdb299;
  border-radius: 6px;
  background: #fffaf2;
  line-height: 1.7;
}
header,
.actions {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
header {
  justify-content: space-between;
}
header h3 {
  margin: 0;
}
header span,
.muted {
  color: var(--muted);
  font-size: 12px;
}
.missing {
  color: #8d4a32;
  font-size: 14px;
}
dl {
  display: grid;
  grid-template-columns: 90px minmax(0, 1fr);
  font-size: 13px;
}
dt,
dd {
  margin: 0;
  padding: 5px 0;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}
dt {
  color: var(--muted);
}
details {
  margin: 12px 0 18px;
  font-size: 13px;
}
summary {
  cursor: pointer;
  margin-bottom: 8px;
}
label {
  display: block;
  font-weight: 600;
}
select {
  display: block;
  box-sizing: border-box;
  width: 100%;
  margin: 6px 0;
  padding: 8px;
  border: 1px solid #c8bdb0;
  border-radius: 4px;
  background: white;
  color: inherit;
  font: inherit;
}
.error {
  color: #9a302c;
  font-size: 13px;
}
.notice,
.receipt {
  color: #47604c;
  font-size: 13px;
}
.receipt {
  padding: 14px;
  border: 1px solid #b7c8b9;
  border-radius: 4px;
  background: #f3f7f1;
}
button {
  font-size: 13px;
}
a {
  color: #7f3c2e;
}
@media (max-width: 760px) {
  .consultation-form {
    margin: 0 18px 18px;
    padding: 16px;
  }
}
</style>
