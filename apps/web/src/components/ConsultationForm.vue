<script setup lang="ts">
import { computed, reactive, ref, watch, onMounted, onBeforeUnmount } from 'vue';
import { RouterLink } from 'vue-router';
import {
  auctionSessionsResponseSchema,
  type AuctionSession,
  type ConsultationFields,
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
  update: [value: { action: 'update'; text?: string; fields?: ConsultationPatch }];
  confirm: [value: { action: 'confirm'; confirmed: true }];
  cancel: [];
  refresh: [];
}>();
const values = reactive({
  name: '',
  contact: '',
  auctionSessionId: '',
  question: '',
  consent: false,
});
const supplement = ref('');
const sessions = ref<AuctionSession[]>([]);
const sessionsLoading = ref(false);
const sessionsError = ref('');
let sessionsRequest: AbortController | undefined;
async function loadSessions() {
  sessionsRequest?.abort();
  const request = new AbortController();
  sessionsRequest = request;
  sessionsLoading.value = true;
  sessionsError.value = '';
  try {
    const pages = await Promise.all(
      ['upcoming', 'ongoing'].map(async (status) => {
        const response = await fetch(
          `/api/auction-sessions?status=${status}&pageSize=50&sort=startAsc`,
          {
            signal: AbortSignal.any([request.signal, AbortSignal.timeout(15000)]),
            credentials: 'same-origin',
          },
        );
        if (!response.ok) throw new Error('Catalogue unavailable');
        return auctionSessionsResponseSchema.parse(await response.json()).data;
      }),
    );
    if (sessionsRequest !== request || request.signal.aborted) return;
    sessions.value = [...new Map(pages.flat().map((session) => [session.id, session])).values()];
  } catch {
    if (sessionsRequest === request && !request.signal.aborted)
      sessionsError.value = '暂时无法读取可咨询的拍场，请重试。';
  } finally {
    if (sessionsRequest === request) sessionsLoading.value = false;
  }
}
onMounted(() => {
  void loadSessions();
});
onBeforeUnmount(() => {
  sessionsRequest?.abort();
});
watch(
  () => `${props.draft.id}:${props.draft.version}`,
  () => {
    const fields = props.draft.fields;
    values.name = fields.name ?? '';
    values.contact = fields.contact ?? '';
    values.auctionSessionId = fields.auctionSessionId ?? '';
    values.question = fields.question ?? '';
    values.consent = fields.consent === true;
    supplement.value = '';
  },
  { immediate: true },
);
const patch = computed<ConsultationFields>(() => ({
  name: values.name.trim() || null,
  contact: values.contact.trim() || null,
  auctionSessionId: values.auctionSessionId.trim() || null,
  question: values.question.trim() || null,
  consent: values.consent,
}));
const dirty = computed(() => {
  const stored = props.draft.fields;
  return Object.entries(patch.value).some(([key, value]) =>
    key === 'consent'
      ? (stored.consent === true) !== value
      : stored[key as keyof ConsultationFields] !== value,
  );
});
const disabled = computed(() => !props.editable || props.busy || props.submitting);
const canConfirm = computed(
  () =>
    !disabled.value &&
    !dirty.value &&
    !supplement.value.trim() &&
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
function save() {
  if (!disabled.value && dirty.value) emit('update', { action: 'update', fields: patch.value });
}
function addText() {
  if (!disabled.value && !dirty.value && supplement.value.trim())
    emit('update', { action: 'update', text: supplement.value.trim() });
}
</script>

<template>
  <section class="consultation-form" aria-labelledby="consultation-heading">
    <header>
      <div>
        <p class="eyebrow">本地演示 · 非正式竞买登记</p>
        <h3 id="consultation-heading">参拍咨询预约</h3>
      </div>
      <span>{{ statusLabels[draft.status] }} · 版本 {{ draft.version }}</span>
    </header>
    <p class="explanation">
      表单暂停时仍可在下方发送其他问题。补充预约信息请使用此面板，只有点击确认提交才会保存预约回执。
    </p>
    <div v-if="draft.receipt" class="receipt" role="status">
      <strong>演示预约已保存</strong>
      <p>回执号：{{ draft.receipt.reference }}</p>
      <p>提交时间：{{ formatDate(draft.receipt.submittedAt) }}</p>
      <p>此回执仅用于本地项目演示，不表示中国嘉德已受理预约。</p>
    </div>
    <template v-else>
      <p v-if="draft.missing.length" class="missing">
        待补充：{{ draft.missing.map((field) => fieldLabels[field]).join('、') }}
      </p>
      <p v-if="!editable && draft.status !== 'cancelled'" class="muted" role="status">
        草稿正在处理中，请等待执行状态更新。
      </p>
      <p v-if="draft.status === 'cancelled'" class="muted">
        这份草稿已取消，不能继续编辑。可在聊天中提出新的咨询预约。
      </p>
    </template>

    <form v-if="!draft.receipt && draft.status !== 'cancelled'" @submit.prevent="save">
      <fieldset :disabled="disabled">
        <legend>核对和修改草稿</legend>
        <div class="form-grid">
          <label
            >称呼<input
              v-model="values.name"
              maxlength="80"
              autocomplete="off"
              placeholder="例如：演示用户"
          /></label>
          <label
            >联系方式<input
              v-model="values.contact"
              maxlength="120"
              autocomplete="off"
              placeholder="手机号或邮箱，请使用演示信息"
          /></label>
          <label class="wide"
            >感兴趣的拍场
            <select v-model="values.auctionSessionId" :disabled="sessionsLoading">
              <option value="">请选择拍场</option>
              <option
                v-if="
                  values.auctionSessionId &&
                  !sessions.some((session) => session.id === values.auctionSessionId)
                "
                :value="values.auctionSessionId"
                disabled
              >
                已保存的拍场（请刷新目录核对是否仍有效）
              </option>
              <option v-for="session in sessions" :key="session.id" :value="session.id">
                {{ session.title }} · {{ session.city }} · {{ formatDate(session.startsAt) }}
              </option>
            </select>
            <small
              >展示即将开始和进行中的演示拍场；<RouterLink
                to="/sessions"
                target="_blank"
                rel="noopener noreferrer"
                >查看拍场详情</RouterLink
              >。</small
            >
          </label>
          <p v-if="sessionsLoading" class="muted" role="status">正在读取拍场…</p>
          <p v-else-if="sessionsError" role="alert">
            {{ sessionsError }}
            <button type="button" class="secondary" @click="loadSessions">重试</button>
          </p>
          <p v-else-if="!sessions.length" class="muted">
            当前没有可咨询的演示拍场，请稍后查看目录。
          </p>
          <label class="wide"
            >咨询内容<textarea
              v-model="values.question"
              maxlength="2000"
              rows="3"
              placeholder="希望咨询什么？"
            />
          </label>
        </div>
        <label class="consent"
          ><input
            v-model="values.consent"
            type="checkbox"
          />我同意就此咨询使用所填联系方式联系我（本地演示）。</label
        >
        <p class="muted">勾选同意后需先保存草稿，再确认提交。模型不会替你作出同意。</p>
        <button type="submit" class="secondary" :disabled="!dirty || submitting">
          {{ submitting ? '正在处理…' : '保存草稿修改' }}
        </button>
      </fieldset>
    </form>

    <form
      v-if="!draft.receipt && draft.status !== 'cancelled'"
      class="supplement"
      @submit.prevent="addText"
    >
      <label for="form-supplement">用对话补充表单</label>
      <textarea
        id="form-supplement"
        v-model="supplement"
        :disabled="disabled"
        maxlength="4000"
        rows="2"
        placeholder="例如：称呼用演示用户，我想咨询这场拍卖的预展安排。"
      />
      <p v-if="dirty" class="muted">草稿中有未保存修改，请先保存，再补充文字。</p>
      <button :disabled="disabled || dirty || !supplement.trim()">补充表单信息</button>
    </form>

    <div v-if="!draft.receipt && draft.status !== 'cancelled'" class="confirmation">
      <strong>提交前核对</strong>
      <dl>
        <div
          v-for="field in ['name', 'contact', 'auctionSessionId', 'question'] as const"
          :key="field"
          class="summary-row"
        >
          <dt>{{ fieldLabels[field] }}</dt>
          <dd>{{ draft.fields[field] ?? '尚未填写' }}</dd>
        </div>
        <dt>联系同意</dt>
        <dd>{{ draft.fields.consent === true ? '已明确同意' : '尚未同意' }}</dd>
      </dl>
      <p v-if="dirty || supplement.trim()" class="muted">
        上面展示的是已保存的版本。请先保存修改或处理补充文字，再确认提交。
      </p>
      <div class="actions">
        <button
          :disabled="!canConfirm"
          @click="emit('confirm', { action: 'confirm', confirmed: true })"
        >
          确认提交咨询
        </button>
        <button class="secondary" :disabled="disabled" @click="emit('cancel')">取消这份草稿</button>
      </div>
    </div>
    <div v-if="error" class="error" role="alert">
      <p>{{ error }}</p>
      <button class="secondary" :disabled="submitting" @click="emit('refresh')">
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
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
header h3,
header p {
  margin: 0;
}
header span,
.eyebrow,
.muted,
small {
  color: var(--muted);
  font-size: 12px;
}
.explanation {
  font-size: 13px;
}
.missing {
  color: #8d4a32;
  font-size: 14px;
}
fieldset {
  border: 0;
  padding: 0;
  margin: 18px 0;
  min-width: 0;
}
legend {
  font-weight: 600;
  margin-bottom: 10px;
}
.form-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}
.form-grid label,
.supplement label {
  display: grid;
  gap: 5px;
  font-size: 13px;
}
.wide {
  grid-column: 1 / -1;
}
input:not([type='checkbox']),
select,
textarea {
  box-sizing: border-box;
  width: 100%;
  padding: 10px;
  border: 1px solid #c8bdb0;
  border-radius: 4px;
  background: white;
  color: inherit;
  font: inherit;
}
textarea {
  resize: vertical;
}
.consent {
  display: flex;
  align-items: start;
  gap: 8px;
  margin-top: 16px;
  font-size: 13px;
}
.consent input {
  margin-top: 5px;
}
.supplement,
.confirmation {
  border-top: 1px solid var(--line);
  padding-top: 16px;
  margin-top: 18px;
}
.supplement button {
  margin-top: 8px;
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
.summary-row {
  display: contents;
}
.actions {
  justify-content: flex-start;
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
  .form-grid {
    grid-template-columns: 1fr;
  }
}
</style>
