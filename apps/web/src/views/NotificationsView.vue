<script setup lang="ts">
import Icon from '../components/Icon.vue';
import IconButton from '../components/IconButton.vue';
import InfoHint from '../components/InfoHint.vue';
import { onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { api, ApiError } from '../services/api';
import { errorMessage, vaultLabel, when } from '../services/helpers';
import {
  notificationMessage,
  unreadNotifications,
  setNotificationCount,
  refreshNotificationCount,
  type NotificationList,
  type NotificationRow,
} from '../services/notifications';
import { useWorkspaceStore } from '../stores/workspace';
import NotificationPreferences from '../components/NotificationPreferences.vue';
const { t, te } = useI18n();
const router = useRouter();
const ws = useWorkspaceStore();
const preferencesOpen = ref(false);
const views = ['inbox', 'unread', 'archived'] as const;
const view = ref<(typeof views)[number]>('inbox');
const rows = ref<NotificationRow[]>([]);
const next = ref<number | null>(null);
const busy = ref(false);
const loaded = ref(false);
const error = ref('');
const message = (row: NotificationRow) =>
  notificationMessage(row, t, te, (id) => {
    const found = ws.vaults.find((x) => x.id === id);
    return found ? vaultLabel(found, t) : '—';
  });
async function load(more = false): Promise<void> {
  busy.value = true;
  error.value = '';
  const selected = view.value;
  try {
    const result = await api<NotificationList>(
      'GET',
      `/notifications?view=${selected}${more && next.value ? `&before=${next.value}` : ''}`,
    );
    if (selected !== view.value) return;
    rows.value = more ? [...rows.value, ...result.items] : result.items;
    next.value = result.next;
    setNotificationCount(result.unread);
    loaded.value = true;
  } catch (e) {
    error.value = errorMessage(e, t);
  } finally {
    busy.value = false;
  }
}
onMounted(() => load());
watch(view, () => {
  rows.value = [];
  loaded.value = false;
  void load();
});
async function change(
  row: NotificationRow,
  body: { read?: boolean; archived?: boolean },
): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    const updated = await api<Pick<NotificationRow, 'readAt' | 'archivedAt'>>(
      'PATCH',
      `/notifications/${row.id}`,
      body,
    );
    Object.assign(row, updated);
    if ((view.value === 'archived') !== !!row.archivedAt || (view.value === 'unread' && row.readAt))
      rows.value = rows.value.filter((r) => r.id !== row.id);
    if (!rows.value.length && next.value) await load(true);
    else await refreshNotificationCount();
  } catch (e) {
    error.value = errorMessage(e, t);
  } finally {
    busy.value = false;
  }
}
async function bulk(action: 'read-all' | 'archive-all'): Promise<void> {
  if (busy.value || (action === 'archive-all' && !window.confirm(t('notifications.archiveInbox'))))
    return;
  busy.value = true;
  error.value = '';
  try {
    await api('POST', `/notifications/${action}`, {});
    await load();
  } catch (e) {
    error.value = errorMessage(e, t);
  } finally {
    busy.value = false;
  }
}
async function open(row: NotificationRow): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    const destination = await api<{ path: string; vaultId?: string }>(
      'GET',
      `/notifications/${row.id}/destination`,
    );
    await api('PATCH', `/notifications/${row.id}`, { read: true });
    if (!row.readAt && !row.archivedAt)
      setNotificationCount(Math.max(0, unreadNotifications.value - 1));
    if (destination.vaultId) {
      await ws.loadVaults();
      if (ws.vaults.some((v) => v.id === destination.vaultId)) await ws.select(destination.vaultId);
    }
    await router.push(destination.path);
  } catch (e) {
    error.value =
      e instanceof ApiError && e.code === 'notification_target_unavailable'
        ? t('notifications.unavailable')
        : errorMessage(e, t);
  } finally {
    busy.value = false;
  }
}
const vaultName = (row: NotificationRow) =>
  row.vaultId ? ws.vaults.find((v) => v.id === row.vaultId)?.name : '';
</script>
<template>
  <section class="space-y-4" data-testid="notifications-page">
    <header class="flex flex-wrap items-center justify-between gap-2">
      <h1>
        {{ t('notifications.title') }}<InfoHint class="ml-1" :text="t('notifications.hint')" />
      </h1>
      <div class="flex items-center gap-2 max-sm:ml-auto">
        <button
          class="btn"
          type="button"
          :aria-expanded="preferencesOpen"
          aria-controls="notification-settings"
          data-testid="notification-settings"
          @click="preferencesOpen = !preferencesOpen"
        >
          <Icon name="settings" /><span class="max-sm:sr-only">{{
            t('notifications.preferences')
          }}</span>
        </button>
        <IconButton icon="sync" :label="t('entryPanel.refresh')" :disabled="busy" @click="load()" />
      </div>
    </header>
    <NotificationPreferences id="notification-settings" v-show="preferencesOpen" />
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div
        class="flex max-w-full flex-wrap gap-1 rounded-lg bg-slate-100 p-1 text-sm dark:bg-slate-800"
      >
        <button
          v-for="value in views"
          :key="value"
          type="button"
          class="seg sm:min-h-9 max-sm:px-2"
          :class="{ 'seg-on': view === value }"
          :aria-pressed="view === value"
          :disabled="busy"
          :data-testid="`notifications-view-${value}`"
          @click="view = value"
        >
          {{ t(`notifications.views.${value}`) }}
          <span
            v-if="value === 'unread' && unreadNotifications"
            class="num ml-1 text-brand-700 max-[360px]:hidden"
            >{{ unreadNotifications }}</span
          >
        </button>
      </div>
      <div v-if="view !== 'archived'" class="flex flex-wrap gap-2">
        <button
          type="button"
          class="btn-ghost"
          :disabled="busy || !unreadNotifications"
          data-testid="notifications-read-all"
          @click="bulk('read-all')"
        >
          <Icon name="check" />{{ t('notifications.readAll') }}
        </button>
        <button
          type="button"
          class="btn-ghost"
          :disabled="busy || !rows.length"
          data-testid="notifications-archive-all"
          @click="bulk('archive-all')"
        >
          <Icon name="archive" />{{ t('notifications.archiveAll') }}
        </button>
      </div>
    </div>
    <p v-if="error" class="notice notice-error" role="alert">{{ error }}</p>
    <p v-if="busy && !loaded" role="status" class="text-sm text-slate-600 dark:text-slate-300">
      {{ t('common.loading') }}
    </p>
    <p v-else-if="loaded && !rows.length" class="card p-4 text-sm">
      {{
        t(
          view === 'archived'
            ? 'notifications.emptyArchive'
            : view === 'unread'
              ? 'notifications.emptyUnread'
              : 'notifications.empty',
        )
      }}
    </p>
    <ol v-if="rows.length" class="card divide-y divide-slate-200 text-sm dark:divide-slate-800">
      <li
        v-for="row in rows"
        :key="row.id"
        class="grid gap-2 px-4 py-3 transition-colors hover:bg-brand-50/50 md:grid-cols-[minmax(0,1fr)_auto] md:items-center md:gap-4"
        data-testid="notification-row"
      >
        <div class="min-w-0 space-y-1">
          <p
            class="[overflow-wrap:anywhere]"
            :class="!row.readAt ? 'font-semibold' : 'font-medium'"
          >
            <span
              v-if="!row.readAt"
              class="mr-2 inline-block size-2 rounded-full bg-brand-500 align-middle"
              aria-hidden="true"
            />{{ message(row) }}
          </p>
          <div
            class="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs text-slate-600 dark:text-slate-300"
          >
            <span v-if="!row.readAt" class="font-medium text-brand-700">{{
              t('notifications.new')
            }}</span>
            <span class="[overflow-wrap:anywhere]"
              >{{ t(`notifications.categories.${row.category}`)
              }}<template v-if="vaultName(row)"> · {{ vaultName(row) }}</template></span
            >
            <time class="num" :datetime="row.createdAt">{{ when(row.createdAt) }}</time>
          </div>
        </div>
        <div class="row-actions">
          <button
            v-if="row.resourceType !== 'handoff' && row.resourceType !== 'circle'"
            class="btn"
            type="button"
            :disabled="busy"
            data-testid="notification-open"
            @click="open(row)"
          >
            {{ t('notifications.open') }}
          </button>
          <IconButton
            :icon="row.readAt ? 'mail' : 'check'"
            :label="t(row.readAt ? 'notifications.markUnread' : 'notifications.markRead')"
            :disabled="busy"
            data-testid="notification-read"
            @click="change(row, { read: !row.readAt })"
          />
          <IconButton
            :icon="row.archivedAt ? 'inbox' : 'archive'"
            :label="t(row.archivedAt ? 'notifications.restore' : 'notifications.archive')"
            :disabled="busy"
            data-testid="notification-archive"
            @click="change(row, { archived: !row.archivedAt })"
          />
        </div>
      </li>
    </ol>
    <button v-if="next" class="btn" type="button" :disabled="busy" @click="load(true)">
      {{ t('notifications.more') }}
    </button>
  </section>
</template>
