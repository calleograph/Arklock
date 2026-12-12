<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import Icon from '../components/Icon.vue';
import InfoHint from '../components/InfoHint.vue';
import { api, ApiError } from '../services/api';
import { errorMessage, vaultLabel } from '../services/helpers';
import { inspect, passwordHealth, type Issue, type IssueType } from '../services/inspector';
import { policyFrom } from '../services/policy';
import { useBreachCheck } from '../services/vaultIssues';
import { useWorkspaceStore } from '../stores/workspace';

const { t } = useI18n();
const ws = useWorkspaceStore();
const router = useRouter();
const { breached, progress, runBreachCheck, cancel } = useBreachCheck();
const types: IssueType[] = ['weak', 'reused', 'compromised', 'old', 'expired', 'policy'];
const policy = ref<Record<string, unknown> | null>(null);
const defaultAge = computed(() => Number(policy.value?.['security.passwordMaxAgeDays'] ?? 365));
const maxAge = ref(365);
const appliedAge = ref(365);
const loading = ref(true);
const loadError = ref('');
const breachError = ref('');
const reportError = ref('');
const reported = ref('');
const busy = ref(false);
const filter = ref<IssueType | null>(null);
const shown = ref(50);
const ready = computed(
  () => !loading.value && !ws.loading && !loadError.value && ws.current?.unlocked,
);
const local = computed(() =>
  ready.value
    ? inspect(ws.entries, {
        maxAgeDays: policy.value ? appliedAge.value : 0,
        policy: policyFrom(policy.value ?? {}),
      })
    : [],
);
const issues = computed<Issue[]>(() => [
  ...local.value,
  ...[...(breached.value ?? [])].map(([entryId, info]) => ({
    entryId,
    type: 'compromised' as const,
    info,
  })),
]);
const health = computed(() => passwordHealth(ws.entries, issues.value));
const counts = computed(() => {
  const map = new Map<IssueType, number>();
  for (const i of issues.value) map.set(i.type, (map.get(i.type) ?? 0) + 1);
  return map;
});
const rows = computed(() => {
  const grouped = new Map<string, Issue[]>();
  for (const i of issues.value) {
    const list = grouped.get(i.entryId) ?? [];
    list.push(i);
    grouped.set(i.entryId, list);
  }
  return ws.entries.flatMap((e) => {
    const problems = grouped.get(e.id);
    return problems ? [{ id: e.id, title: e.data.title, problems }] : [];
  });
});
const selected = computed(() =>
  filter.value
    ? rows.value.filter((r) => r.problems.some((i) => i.type === filter.value))
    : rows.value,
);
const customAge = computed(() => appliedAge.value !== defaultAge.value);
const canReport = computed(() => ws.current?.permissions.includes('vault.signals'));
watch(filter, () => {
  shown.value = 50;
});
watch([() => ws.entries, appliedAge, breached], () => {
  reported.value = reportError.value = '';
  if (filter.value && !counts.value.has(filter.value)) filter.value = null;
});
async function load(): Promise<void> {
  loading.value = true;
  loadError.value = breachError.value = reportError.value = reported.value = '';
  try {
    policy.value = await api<Record<string, unknown>>('GET', '/auth/policy').catch(() => null);
    appliedAge.value = maxAge.value = defaultAge.value;
    if (!ws.vaults.length || ws.current?.pendingKey) await ws.loadVaults();
    if (ws.current?.unlocked) await ws.loadTree();
  } catch (e) {
    loadError.value = errorMessage(e, t);
  } finally {
    loading.value = false;
  }
}
onMounted(load);

async function checkLeaks(): Promise<void> {
  breachError.value = '';
  try {
    await runBreachCheck();
  } catch (e) {
    breachError.value =
      e instanceof ApiError && e.code === 'range_unavailable'
        ? t('inspector.unavailable')
        : errorMessage(e, t);
  }
}

async function report(): Promise<void> {
  const v = ws.current;
  if (!v || !ready.value || !policy.value || ws.skippedEntries || busy.value || progress.value)
    return;
  busy.value = true;
  reported.value = reportError.value = '';
  try {
    // Пользовательский срок нужен для просмотра. В отчёте действует срок организации.
    const findings = customAge.value
      ? [
          ...inspect(ws.entries, { maxAgeDays: defaultAge.value }),
          ...issues.value.filter((i) => i.type === 'compromised'),
        ]
      : issues.value;
    const items = findings
      .filter((i) => i.type !== 'policy')
      .map((i) => ({ entryId: i.entryId, type: i.type === 'old' ? 'expired' : i.type }));
    const unique = [...new Map(items.map((i) => [`${i.entryId}:${i.type}`, i])).values()];
    if (unique.length > 2000) {
      reportError.value = t('inspector.tooMany');
      return;
    }
    const res = await api<{ created: number; resolved: number }>(
      'POST',
      `/vaults/${v.id}/signals`,
      {
        versions: Object.fromEntries(ws.entries.map((e) => [e.id, e.version])),
        items: unique,
        checkedTypes: ['weak', 'reused', 'expired', ...(breached.value ? ['compromised'] : [])],
      },
    );
    reported.value = t('inspector.reported', res);
  } catch (e) {
    reportError.value =
      e instanceof ApiError && e.code === 'stale_report'
        ? t('inspector.stale')
        : errorMessage(e, t);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <section class="space-y-4">
    <header class="flex items-center justify-between gap-3">
      <div class="min-w-0">
        <h1>
          {{ t('inspector.title')
          }}<InfoHint class="ml-1" :text="t('corporate.method')" :details="t('inspector.scope')" />
        </h1>
        <p v-if="ws.current" class="text-sm break-words text-slate-600 dark:text-slate-300">
          {{ vaultLabel(ws.current, t) }}
        </p>
      </div>
      <button type="button" class="btn shrink-0" @click="router.push('/')">
        {{ t('settings.back') }}
      </button>
    </header>
    <p v-if="loading || ws.loading" role="status" class="text-sm">{{ t('common.loading') }}</p>
    <div
      v-else-if="!ready"
      class="notice notice-error flex flex-wrap items-center gap-3"
      role="alert"
    >
      {{ loadError || t('inspector.locked') }}
      <button type="button" class="btn" @click="load">{{ t('common.retry') }}</button>
    </div>
    <template v-else>
      <div
        v-if="!policy"
        class="notice notice-error flex flex-wrap items-center gap-2"
        role="alert"
      >
        {{ t('corporate.policyUnavailable') }}
        <button class="btn" type="button" @click="load">{{ t('common.retry') }}</button>
      </div>
      <div
        v-if="ws.skippedEntries"
        role="alert"
        class="notice notice-error flex flex-wrap items-center gap-2"
      >
        {{ t('inspector.partial', { n: ws.skippedEntries }) }}
        <button class="btn" type="button" @click="load">{{ t('common.retry') }}</button>
      </div>
      <div class="card" data-testid="inspector-summary">
        <div class="grid items-center gap-3 p-3 sm:gap-4 sm:p-4 lg:grid-cols-[1fr_2fr]">
          <div class="flex items-center gap-4">
            <div class="relative grid size-20 shrink-0 place-items-center sm:size-24">
              <svg
                viewBox="0 0 100 100"
                class="absolute inset-0 -rotate-90"
                fill="none"
                stroke-width="7"
                aria-hidden="true"
              >
                <circle
                  cx="50"
                  cy="50"
                  r="44"
                  stroke="currentColor"
                  class="text-slate-200 dark:text-slate-800"
                />
                <circle
                  cx="50"
                  cy="50"
                  r="44"
                  stroke="currentColor"
                  class="text-brand-600 motion-safe:transition-[stroke-dasharray]"
                  pathLength="100"
                  :stroke-dasharray="`${health.total ? health.percent : 0} 100`"
                />
              </svg>
              <span class="num text-2xl font-semibold" data-testid="score">{{
                health.total ? health.percent + '%' : '—'
              }}</span>
            </div>
            <div class="space-y-1">
              <h2 class="font-semibold">{{ t('inspector.score') }}</h2>
              <p class="text-sm">
                {{
                  health.total
                    ? t('inspector.healthy', { ok: health.ok, total: health.total })
                    : t('inspector.noPasswords')
                }}
              </p>
              <p v-if="health.total" class="text-xs text-slate-600 dark:text-slate-300">
                {{ t(breached ? 'inspector.checked' : 'overview.healthNoLeaks') }}
              </p>
            </div>
          </div>
          <div
            class="grid grid-cols-2 gap-x-2 gap-y-1 sm:gap-x-4"
            role="group"
            :aria-label="t('inspector.filter')"
          >
            <button
              v-for="type in types"
              :key="type"
              type="button"
              :aria-pressed="filter === type"
              :disabled="!counts.has(type)"
              class="flex min-h-11 items-center justify-between gap-1 rounded-md bg-slate-100 px-2 py-1 text-left text-sm max-sm:text-xs max-sm:flex-wrap disabled:bg-transparent enabled:text-brand-700 dark:enabled:text-slate-100 dark:bg-slate-800 dark:disabled:bg-transparent sm:gap-2 transition-colors enabled:cursor-pointer enabled:hover:bg-brand-50 aria-pressed:bg-brand-100 aria-pressed:text-brand-700 disabled:text-slate-600 dark:disabled:text-slate-300"
              :data-testid="`filter-${type}`"
              @click="filter = filter === type ? null : type"
            >
              <span class="sm:hidden">{{ t(`inspector.short.${type}`) }}</span>
              <span class="max-sm:hidden">{{ t(`issue.${type}`) }}</span>
              <span
                class="num shrink-0"
                :class="counts.has(type) ? 'badge-brand font-semibold' : 'text-xs'"
                :data-testid="`count-${type}`"
                >{{
                  (type === 'compromised' && !breached) ||
                  (!policy && (type === 'policy' || type === 'old'))
                    ? t('corporate.unchecked')
                    : (counts.get(type) ?? 0)
                }}</span
              >
            </button>
          </div>
        </div>
        <form
          class="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 p-4 dark:border-slate-800"
          @submit.prevent="appliedAge = maxAge"
        >
          <div class="flex flex-wrap items-center gap-2 max-sm:w-full">
            <label for="inspector-age" class="text-sm max-sm:w-full">{{
              t('inspector.maxAge')
            }}</label>
            <input
              id="inspector-age"
              v-model.number="maxAge"
              type="number"
              min="0"
              max="3650"
              required
              class="input !w-24 max-sm:grow"
              :disabled="busy || !policy"
            />
            <button
              type="submit"
              class="btn max-sm:grow"
              :disabled="busy || !policy"
              data-testid="btn-analyze"
            >
              {{ t('inspector.analyze') }}
            </button>
          </div>
          <button v-if="progress" type="button" class="btn max-sm:w-full" @click="cancel">
            {{ t('common.cancel') }}
            <span class="num" role="status">{{ progress.done }} / {{ progress.total }}</span>
          </button>
          <button
            v-else
            class="btn-primary max-sm:w-full"
            type="button"
            data-testid="btn-breach"
            :disabled="busy || !health.total"
            @click="checkLeaks"
          >
            <Icon name="shield" />{{ t('inspector.checkBreaches') }}
          </button>
        </form>
        <p class="px-4 pb-4 text-xs text-slate-600 dark:text-slate-300">
          {{ t('inspector.privacy') }}
        </p>
      </div>
      <p v-if="breachError" class="notice notice-error" role="alert" data-testid="breach-error">
        {{ breachError }}
      </p>
      <p v-if="customAge" class="text-sm" role="status">
        {{ t('inspector.custom', { days: defaultAge, age: appliedAge }) }}
      </p>
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex flex-wrap items-center gap-2">
          <h2 class="font-semibold" aria-live="polite">
            {{ filter ? t(`issue.${filter}`) : t('corporate.attention') }} · {{ selected.length }}
          </h2>
          <button
            v-if="filter"
            type="button"
            class="btn-ghost"
            data-testid="inspector-reset"
            @click="filter = null"
          >
            <Icon name="x" />{{ t('inspector.reset') }}
          </button>
        </div>
        <button
          v-if="canReport"
          type="button"
          class="btn"
          :aria-busy="busy"
          :disabled="busy || !policy || !!ws.skippedEntries || !!progress || !ws.entries.length"
          data-testid="btn-report"
          @click="report"
        >
          <Icon name="bell" />{{ t('inspector.report') }}
        </button>
      </div>
      <div
        v-if="reportError"
        class="notice notice-error flex flex-wrap items-center gap-2"
        role="alert"
        data-testid="report-error"
      >
        {{ reportError }}
        <button type="button" class="btn" @click="load">{{ t('entryPanel.refresh') }}</button>
      </div>
      <p
        v-if="reported"
        class="text-sm text-emerald-800 dark:text-emerald-300"
        role="status"
        data-testid="inspector-reported"
      >
        {{ reported }}
      </p>
      <div v-if="selected.length" class="card">
        <ul
          class="divide-y divide-slate-200 text-sm dark:divide-slate-800"
          data-testid="issues-list"
        >
          <li
            v-for="row in selected.slice(0, shown)"
            :key="row.id"
            class="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 px-4 py-3 transition-colors hover:bg-brand-50/50 md:grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)_auto]"
          >
            <span class="font-medium [overflow-wrap:anywhere]">{{ row.title }}</span>
            <span class="flex flex-wrap gap-1 max-md:col-span-2 max-md:row-start-2">
              <span
                v-for="{ type, info } in row.problems"
                :key="type"
                :class="
                  type === 'compromised'
                    ? 'badge bg-red-100 text-red-900 dark:bg-red-950 dark:text-red-200'
                    : 'badge'
                "
                >{{ t(`issue.${type}`) }}<template v-if="info"> · {{ info }}×</template></span
              >
            </span>
            <button
              type="button"
              class="btn max-md:col-start-2 max-md:row-start-1"
              :aria-label="t('inspector.open') + ' ' + row.title"
              @click="router.push({ path: '/', query: { entry: row.id } })"
            >
              {{ t('inspector.open') }}
            </button>
          </li>
        </ul>
        <button v-if="selected.length > shown" type="button" class="btn m-3" @click="shown += 50">
          {{ t('notifications.more') }}
        </button>
      </div>
      <p v-else-if="policy && !ws.skippedEntries" class="card p-4 text-sm" data-testid="no-issues">
        {{ t(health.total ? 'inspector.clean' : 'inspector.noPasswords') }}
      </p>
    </template>
  </section>
</template>
