import { computed, ref, onScopeDispose, watch } from 'vue';
import { api } from './api';
import { checkBreaches, entriesSnapshot, inspect, type Issue, type IssueType } from './inspector';
import { policyFrom } from './policy';
import { useWorkspaceStore } from '../stores/workspace';

/** Проблемы паролей открытого сейфа — одна логика для обзора и для фильтра списка записей. */
export function useVaultIssues() {
  const ws = useWorkspaceStore();
  const policy = ref<Record<string, unknown> | null>(null);
  const policyFailed = ref(false);
  void api<Record<string, unknown>>('GET', '/auth/policy').then(
    (p) => (policy.value = p),
    () => (policyFailed.value = true),
  );
  const active = computed(() => ws.entries.filter((e) => !e.data.archived));
  const { breached, progress, runBreachCheck } = useBreachCheck();
  const issues = computed<Issue[]>(() => {
    const ids = new Set(active.value.map((e) => e.id));
    return [
      ...inspect(active.value, {
        maxAgeDays: policy.value ? Number(policy.value['security.passwordMaxAgeDays'] ?? 365) : 0,
        policy: policy.value ? policyFrom(policy.value) : undefined,
      }),
      ...[...(breached.value ?? [])]
        .filter(([id]) => ids.has(id))
        .map(([entryId, info]) => ({ entryId, type: 'compromised' as const, info })),
    ];
  });
  const idsOf = (type: IssueType) =>
    new Set(issues.value.filter((i) => i.type === type).map((i) => i.entryId));
  return { policy, policyFailed, active, issues, idsOf, breached, progress, runBreachCheck };
}

/** Один жизненный цикл проверки в обзоре и инспекторе. При блокировке и уходе со страницы останавливаем запросы. */
export function useBreachCheck() {
  const ws = useWorkspaceStore();
  const snapshot = computed(() => entriesSnapshot(ws.currentId, ws.entries));
  const breached = computed(() =>
    ws.breaches?.snapshot === snapshot.value ? ws.breaches.found : null,
  );
  const progress = ref<{ done: number; total: number } | null>(null);
  let request: AbortController | undefined;
  const cancel = () => request?.abort();
  onScopeDispose(cancel);
  watch(snapshot, cancel);
  async function runBreachCheck(): Promise<void> {
    if (progress.value) return;
    const start = snapshot.value;
    request = new AbortController();
    const { signal } = request;
    ws.breaches = null;
    try {
      const found = await checkBreaches(
        ws.entries,
        (done, total) => (progress.value = { done, total }),
        signal,
      );
      if (!signal.aborted && start === snapshot.value) ws.breaches = { snapshot: start, found };
    } catch (e) {
      if (!signal.aborted) throw e;
    } finally {
      progress.value = null;
      request = undefined;
    }
  }
  return { breached, progress, runBreachCheck, cancel };
}
