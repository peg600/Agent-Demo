<script setup lang="ts">
import { computed } from 'vue';
import { RouterLink } from 'vue-router';
import { useConversations } from '../composables/useConversations.js';
import { formatDate, safeSourceUrl } from '../composables/useCatalogue.js';
import ConsultationForm from '../components/ConsultationForm.vue';
import ClarificationCard from '../components/ClarificationCard.vue';
import AnswerContent from '../components/AnswerContent.vue';

const {
  selectedId,
  ready,
  identityRequired,
  identityLoading,
  identityError,
  conversations,
  total,
  page,
  pageSize,
  listLoading,
  listError,
  creating,
  createError,
  conversation,
  messages,
  detailLoading,
  detailError,
  olderLoading,
  olderError,
  hasMore,
  draft,
  sending,
  sendError,
  savedNotice,
  historyRefreshError,
  clarifications,
  choosing,
  clarificationError,
  choiceError,
  loadClarifications,
  choose,
  loadList,
  establishIdentity,
  createConversation,
  loadDetail,
  loadOlder,
  updateDraft,
  sendMessage,
  refreshHistory,
  workflow,
  consultation,
} = useConversations();

const {
  run: activeRun,
  partialAnswer,
  waitingPreviews,
  responseWaitExpired,
  cancelling,
  retryingQuestion,
  canRetryQuestion,
  error: workflowError,
  connection,
  busy: runBusy,
  busyForChanges: runBusyForChanges,
  reconnect,
  cancelRun,
  retryQuestion,
  parkedForm,
  retryForm,
  cancelParkedForm,
} = workflow;
function confirmCancelParkedForm() {
  if (window.confirm('确定取消这份已保留的预约草稿吗？')) void cancelParkedForm();
}
const statusLabels = {
  queued: '等待处理',
  running: '正在处理',
  completed: '已完成',
  failed: '未完成',
  cancelled: '已取消',
  waiting_input: '等待补充或确认表单',
};
const {
  draft: formDraft,
  editable: formEditable,
  loading: formLoading,
  submitting: formSubmitting,
  error: formError,
  notice: formNotice,
  resume: resumeForm,
  cancel: cancelForm,
  refresh: refreshForm,
} = consultation;
// A conversation may contain several pending questions and a separate form.
// Attach choices only to the most recent assistant response of their own run.
const choicesByMessage = computed(() => {
  const responses = new Map<string, string>();
  const groups = new Map<string, typeof clarifications.value>();
  for (const message of messages.value)
    if (message.role === 'assistant' && message.runId) responses.set(message.runId, message.id);
  for (const item of clarifications.value) {
    const target = responses.get(item.runId);
    if (target) groups.set(target, [...(groups.get(target) ?? []), item]);
  }
  return groups;
});
// A paused run can receive query results while another run owns the input.
// Keep its cumulative answer on the latest prompt belonging to that form.
const promptUpdates = computed(() => {
  const byMessage = new Map<string, string>();
  for (const [id, text] of Object.entries(waitingPreviews.value)) {
    const prompt = messages.value.findLast((m) => m.runId === id && m.role === 'assistant');
    if (prompt && text.includes(prompt.content)) byMessage.set(prompt.id, text);
  }
  return byMessage;
});
const visiblePartialAnswer = computed(() => {
  if (!partialAnswer.value.trim()) return '';
  if (existingFinal.value) return '';
  if ([...promptUpdates.value.values()].includes(partialAnswer.value)) return '';
  const lastUserSequence = messages.value.findLast((message) => message.role === 'user')?.sequence;
  return messages.value.some(
    (message) =>
      message.role === 'assistant' &&
      message.runId === activeRun.value?.id &&
      message.sequence > (lastUserSequence ?? 0) &&
      message.content === partialAnswer.value,
  )
    ? ''
    : partialAnswer.value;
});
// A task retry revises one persisted answer. Keep its already-visible tail
// while the replacement prefix still matches, then update that same bubble.
const existingFinal = computed(() =>
  messages.value.find((m) => m.isFinalAnswer && m.runId === activeRun.value?.id),
);
function displayedAnswer(message: (typeof messages.value)[number]) {
  const progress = partialAnswer.value;
  if (message.id === existingFinal.value?.id && progress && !message.content.startsWith(progress))
    return progress;
  return promptUpdates.value.get(message.id) ?? message.content;
}

function onInput(event: Event) {
  updateDraft((event.target as HTMLTextAreaElement).value);
}
</script>

<template>
  <main class="chat-page">
    <header class="chat-intro">
      <h1>拍卖咨询</h1>
      <p>查询拍卖日程、了解参拍规则，或预约拍后咨询。</p>
    </header>

    <section
      v-if="identityRequired || identityLoading"
      class="identity-panel"
      aria-labelledby="identity-heading"
    >
      <h2 id="identity-heading">访客咨询</h2>
      <p>使用本浏览器即可咨询。清除 Cookie 或访客凭证过期后，之前的聊天记录将无法访问。</p>
      <p v-if="identityError" class="chat-error" role="alert">{{ identityError }}</p>
      <button :disabled="identityLoading" @click="establishIdentity">
        {{ identityLoading ? '正在进入…' : '开始咨询' }}
      </button>
    </section>

    <div v-else class="chat-layout">
      <aside class="conversation-sidebar" aria-label="历史会话">
        <div class="sidebar-heading">
          <h2>历史会话</h2>
          <span>{{ total }} 条</span>
        </div>
        <button class="new-conversation" :disabled="!ready || creating" @click="createConversation">
          {{ creating ? '正在创建…' : createError ? '重试创建会话' : '＋ 新建会话' }}
        </button>
        <p v-if="createError" class="chat-error" role="alert">{{ createError }}</p>
        <p v-if="listLoading" role="status">正在读取会话…</p>
        <div v-if="listError" class="chat-error" role="alert">
          <p>{{ listError }}</p>
          <button class="secondary" @click="loadList()">重试加载</button>
        </div>
        <p v-if="ready && !listLoading && !listError && !conversations.length" class="muted">
          还没有会话，先新建一条咨询吧。
        </p>
        <ul class="conversation-list">
          <li v-for="item in conversations" :key="item.id">
            <RouterLink
              :to="`/chat/${item.id}`"
              :class="{ selected: selectedId === item.id }"
              :aria-current="selectedId === item.id ? 'page' : undefined"
            >
              <strong>{{ item.title }}</strong>
              <span>{{ item.messageCount }} 条消息</span>
              <time :datetime="item.updatedAt">{{ formatDate(item.updatedAt) }}</time>
            </RouterLink>
          </li>
        </ul>
        <nav v-if="total > pageSize" class="chat-pagination" aria-label="会话分页">
          <button
            class="secondary"
            :disabled="listLoading || page <= 1"
            @click="loadList(page - 1)"
          >
            上一页
          </button>
          <span>{{ page }} / {{ Math.ceil(total / pageSize) }}</span>
          <button
            class="secondary"
            :disabled="listLoading || page * pageSize >= total"
            @click="loadList(page + 1)"
          >
            下一页
          </button>
        </nav>
      </aside>

      <section
        class="message-panel"
        aria-labelledby="conversation-heading"
        :aria-busy="detailLoading"
      >
        <header class="message-heading">
          <h2 id="conversation-heading">{{ conversation?.title ?? '开始一段咨询' }}</h2>
        </header>
        <div v-if="!selectedId" class="chat-empty">
          <h3>关于拍卖，有什么想了解的？</h3>
          <p>新建会话或选择左侧历史，记录你的咨询。</p>
        </div>
        <p v-else-if="detailLoading" class="chat-empty" role="status">正在读取历史消息…</p>
        <div v-else-if="detailError" class="chat-empty chat-error" role="alert">
          <p>{{ detailError }}</p>
          <button class="secondary" @click="loadDetail">重试读取</button>
        </div>
        <template v-else-if="conversation">
          <div class="history-actions">
            <button v-if="hasMore" class="secondary" :disabled="olderLoading" @click="loadOlder">
              {{ olderLoading ? '正在读取…' : '加载更早的消息' }}
            </button>
            <p v-if="olderError" class="chat-error" role="alert">
              {{ olderError }} 可再次点击加载。
            </p>
          </div>
          <p v-if="!messages.length && !visiblePartialAnswer" class="chat-empty">
            此会话还没有消息，可以先写下你的问题。
          </p>
          <ol v-else class="message-list" aria-label="消息历史">
            <li
              v-for="message in messages"
              :key="message.id"
              :class="['message', `message-${message.role}`]"
            >
              <div class="message-meta">
                <strong>{{
                  message.role === 'user'
                    ? '你'
                    : message.role === 'assistant'
                      ? '客服助手'
                      : '系统'
                }}</strong><time :datetime="message.createdAt">{{
                  formatDate(message.createdAt)
                }}</time>
              </div>
              <p v-if="message.role === 'assistant'">
                <AnswerContent :content="displayedAnswer(message)" />
              </p>
              <p v-else>{{ message.content }}</p>
              <details v-if="message.sources.length" class="answer-sources">
                <summary>回答来源（{{ message.sources.length }}）</summary>
                <ol>
                  <li v-for="source in message.sources" :key="source.id">
                    <a
                      v-if="safeSourceUrl(source.url)"
                      :href="safeSourceUrl(source.url)!"
                      target="_blank"
                      rel="noopener noreferrer"
                      >{{ source.title }}</a
                    >
                    <strong v-else>{{ source.title }}</strong>
                    <span class="source-version">版本 {{ source.version }}</span>
                    <p>{{ source.excerpt }}</p>
                  </li>
                </ol>
              </details>
              <ClarificationCard
                v-for="item in choicesByMessage.get(message.id)"
                :key="`${item.runId}-${item.taskId}-${item.version}`"
                :item="item"
                :has-form="!!formDraft && formEditable"
                :disabled="
                  runBusyForChanges ||
                  cancelling ||
                  sending ||
                  formSubmitting ||
                  !!clarificationError
                "
                :pending="choosing"
                @choose="choose"
              />
            </li>
            <li
              v-if="visiblePartialAnswer"
              class="message message-assistant answer-preview"
              aria-live="polite"
            >
              <div class="message-meta"><strong>客服助手</strong></div>
              <p><AnswerContent :content="visiblePartialAnswer" /></p>
            </li>
          </ol>
          <div
            v-if="clarificationError || choiceError"
            class="workflow-panel chat-error"
            role="alert"
          >
            <p>{{ clarificationError || choiceError }}</p>
            <button
              v-if="clarificationError"
              class="secondary"
              type="button"
              @click="loadClarifications"
            >
              重新读取选项
            </button>
          </div>
          <section
            v-if="activeRun || workflowError || runBusy || responseWaitExpired"
            class="workflow-panel"
            aria-label="回答处理状态"
          >
            <div class="workflow-heading">
              <strong role="status">{{
                responseWaitExpired
                  ? '本次等待已结束'
                  : activeRun
                    ? activeRun.status === 'waiting_input' && !activeRun.interruptId
                      ? '等待选择查询对象'
                      : statusLabels[activeRun.status]
                    : '读取运行状态…'
              }}</strong>
              <button
                v-if="activeRun && ['queued', 'running'].includes(activeRun.status)"
                class="secondary"
                :disabled="cancelling"
                @click="cancelRun"
              >
                {{ cancelling ? '正在取消…' : '取消本次回答' }}
              </button>
            </div>
            <p
              v-if="
                !responseWaitExpired &&
                (connection === 'connecting' || connection === 'reconnecting')
              "
              class="muted"
              role="status"
            >
              {{ connection === 'reconnecting' ? '连接中断，正在重连…' : '正在连接执行状态…' }}
            </p>
            <p v-if="responseWaitExpired" class="muted" role="status">
              {{
                visiblePartialAnswer
                  ? '上方是目前可用的回答。'
                  : '暂未收到回答，若有结果会显示在会话中。'
              }}
            </p>
            <p v-if="activeRun?.status === 'failed'" class="chat-error" role="alert">
              {{ activeRun.errorMessage ?? '本次回答未能完成。' }}
            </p>
            <button
              v-if="canRetryQuestion && (activeRun?.retryableTasks?.length ?? 0) <= 1"
              type="button"
              class="secondary"
              :disabled="runBusy || sending || formSubmitting || !!choosing"
              @click="retryQuestion(activeRun?.retryableTasks?.[0]?.taskId)"
            >
              {{ retryingQuestion ? '正在重试…' : '只重试回答' }}
            </button>
            <template v-if="canRetryQuestion && (activeRun?.retryableTasks?.length ?? 0) > 1">
              <button
                v-for="task in activeRun?.retryableTasks"
                :key="task.taskId"
                type="button"
                class="secondary"
                :disabled="runBusy || sending || formSubmitting || !!choosing"
                @click="retryQuestion(task.taskId)"
              >
                重试「{{ task.question }}」
              </button>
            </template>
            <p v-if="activeRun?.status === 'cancelled'" class="muted">
              已取消本次回答，提问与已有历史仍保留。
            </p>
            <div v-if="workflowError" class="chat-error" role="alert">
              <p>{{ workflowError }}</p>
              <button class="secondary" @click="reconnect">重新连接</button>
            </div>
          </section>
          <section v-if="parkedForm" class="workflow-panel" aria-label="预约恢复">
            <p v-if="activeRun?.id !== parkedForm.id">预约处理暂时中断，草稿已保留。</p>
            <button
              type="button"
              class="secondary"
              :disabled="runBusyForChanges || sending || cancelling || !!choosing"
              @click="retryForm"
            >
              重试原预约操作
            </button>
            <button
              type="button"
              class="secondary"
              :disabled="runBusyForChanges || sending || cancelling || !!choosing"
              @click="confirmCancelParkedForm"
            >
              取消保留的草稿
            </button>
          </section>
          <ConsultationForm
            v-if="formDraft"
            :key="formDraft.id"
            :draft="formDraft"
            :editable="formEditable"
            :busy="runBusyForChanges || sending || formLoading || !!choosing"
            :submitting="formSubmitting"
            :error="formError"
            :notice="formNotice"
            @update="resumeForm"
            @confirm="resumeForm"
            @cancel="cancelForm"
            @refresh="refreshForm"
          />
          <div v-else-if="formError" class="workflow-panel chat-error" role="alert">
            <p>{{ formError }}</p>
            <button class="secondary" @click="reconnect">重新读取表单</button>
          </div>
          <form class="message-composer" @submit.prevent="sendMessage">
            <div v-if="historyRefreshError" class="chat-error" role="alert">
              <p>最新历史读取失败，回答可能已保存。{{ historyRefreshError }}</p>
              <button type="button" class="secondary" @click="refreshHistory()">
                重新读取历史
              </button>
            </div>
            <label for="chat-content">聊天消息</label>
            <p v-if="formDraft && formEditable" class="muted">
              在这里补充或修改预约信息，也可以同时问拍卖相关问题。
            </p>
            <p v-if="choicesByMessage.size" class="muted">
              请点击对应问题下的选项继续查询，也可以直接提新问题。
            </p>
            <p v-else-if="clarifications.length && hasMore" class="muted">
              更早的消息里有待选择的查询，可在上方加载历史消息查看。
            </p>
            <textarea
              id="chat-content"
              :value="draft"
              :disabled="sending"
              maxlength="4000"
              rows="4"
              :placeholder="
                formDraft && formEditable
                  ? '例如：称呼改为小张，这周末有什么拍卖会？'
                  : '例如：参拍前需要了解什么？再帮我找北京的书画拍场。'
              "
              aria-describedby="composer-help"
              @input="onInput"
            ></textarea>
            <div class="composer-footer">
              <span id="composer-help">{{ draft.length }} / 4000 · Enter 换行</span
              ><button
                :disabled="
                  sending ||
                  formSubmitting ||
                  !!choosing ||
                  runBusy ||
                  !draft.trim() ||
                  draft.length > 4000
                "
              >
                {{
                  sending
                    ? '正在发送…'
                    : runBusy
                      ? '回答处理中'
                      : sendError
                        ? '重试发送'
                        : '发送消息'
                }}
              </button>
            </div>
            <p v-if="sendError" class="chat-error" role="alert">
              {{ sendError }} 保留原内容重试可避免重复保存。
            </p>
            <p v-if="savedNotice" class="saved-notice" role="status">{{ savedNotice }}</p>
          </form>
        </template>
      </section>
    </div>
  </main>
</template>

<style scoped>
.chat-intro {
  margin-bottom: 28px;
}
.chat-intro h1 {
  margin: 8px 0 12px;
}
.chat-intro p,
.muted {
  color: var(--muted);
}
.identity-panel,
.conversation-sidebar,
.message-panel {
  border: 1px solid var(--line);
  border-radius: 8px;
  background: #fffdf9;
}
.identity-panel {
  padding: 28px;
  line-height: 1.8;
}
.chat-layout {
  display: grid;
  grid-template-columns: 280px minmax(0, 1fr);
  gap: 20px;
  align-items: start;
}
.conversation-sidebar {
  padding: 20px;
}
.sidebar-heading,
.message-heading,
.composer-footer,
.message-meta,
.chat-pagination {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.sidebar-heading h2,
.message-heading h2 {
  font-size: 18px;
  margin: 0;
}
.sidebar-heading span,
.message-meta,
.composer-footer span,
.chat-pagination {
  color: var(--muted);
  font-size: 12px;
}
.new-conversation {
  width: 100%;
  margin-top: 20px;
}
.conversation-list,
.message-list {
  list-style: none;
  padding: 0;
}
.conversation-list {
  margin: 18px 0;
}
.conversation-list li + li {
  margin-top: 8px;
}
.conversation-list a {
  display: grid;
  gap: 6px;
  padding: 12px;
  border: 1px solid transparent;
  border-radius: 5px;
  text-decoration: none;
  color: inherit;
  overflow-wrap: anywhere;
}
.conversation-list a:hover,
.conversation-list a.selected {
  background: #f2e9df;
  border-color: #ddc8b7;
}
.conversation-list a span,
.conversation-list time {
  color: var(--muted);
  font-size: 12px;
}
.chat-pagination {
  flex-wrap: wrap;
}
.chat-pagination button {
  padding: 7px 9px;
  font-size: 12px;
}
.message-panel {
  overflow: hidden;
  min-height: 460px;
}
.message-heading {
  padding: 22px 24px;
  border-bottom: 1px solid var(--line);
}
.message-heading h2 {
  overflow-wrap: anywhere;
}
.chat-empty {
  padding: 36px 24px;
  color: var(--muted);
  line-height: 1.8;
}
.chat-empty h3 {
  color: #51463e;
  font-weight: 500;
}
.history-actions {
  text-align: center;
  padding: 20px 20px 0;
  font-size: 12px;
}
.message-list {
  margin: 0;
  padding: 24px;
  display: grid;
  gap: 20px;
}
.message {
  padding: 16px;
  background: #f1ede6;
  border-radius: 6px;
  max-width: 95%;
  min-width: 0;
}
.message-user {
  margin-left: 24px;
  background: #f4e6dd;
}
.message p {
  margin: 12px 0 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  line-height: 1.8;
}
.message-meta {
  flex-wrap: wrap;
}
.message-composer {
  padding: 24px;
  border-top: 1px solid var(--line);
}
.message-composer label {
  display: block;
  font-size: 14px;
  margin-bottom: 10px;
}
.message-composer textarea {
  display: block;
  width: 100%;
  resize: vertical;
  min-height: 112px;
  border: 1px solid #c8bdb0;
  border-radius: 5px;
  padding: 12px;
  font: inherit;
  line-height: 1.7;
  background: white;
  color: inherit;
}
.message-composer textarea:focus-visible {
  outline: 3px solid #b28450;
  outline-offset: 3px;
}
.composer-footer {
  margin-top: 12px;
}
.chat-error {
  color: #9a302c;
  font-size: 14px;
  line-height: 1.7;
}
.saved-notice {
  color: #47604c;
  font-size: 14px;
}
.workflow-panel {
  margin: 0 24px 24px;
  padding: 18px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: #f8f4ed;
  line-height: 1.7;
  overflow-wrap: anywhere;
}
.workflow-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.workflow-heading button {
  font-size: 12px;
}
.answer-preview p {
  white-space: pre-wrap;
}
.answer-sources {
  margin-top: 18px;
  font-size: 13px;
}
.answer-sources summary {
  cursor: pointer;
  color: #7f3c2e;
}
.answer-sources ol {
  padding-left: 20px;
}
.answer-sources li {
  margin-top: 14px;
  overflow-wrap: anywhere;
}
.answer-sources a {
  color: #7f3c2e;
}
.source-version {
  display: block;
  color: var(--muted);
  font-size: 12px;
  margin-top: 5px;
}
@media (max-width: 760px) {
  .chat-page {
    padding: 28px 16px;
  }
  .chat-layout {
    grid-template-columns: minmax(0, 1fr);
  }
  .conversation-list {
    max-height: 240px;
    overflow: auto;
  }
  .message-heading,
  .message-list,
  .message-composer {
    padding: 18px;
  }
  .message-heading {
    flex-wrap: wrap;
  }
  .message-user {
    margin-left: 8px;
  }
}
</style>
