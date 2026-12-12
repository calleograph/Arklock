<script setup lang="ts">
import InfoHint from './InfoHint.vue';
import UnsavedHint from './UnsavedHint.vue';
import Icon from './Icon.vue';
import { onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { api } from '../services/api';
import { useDirty } from '../services/dirty';
import { errorMessage } from '../services/helpers';
const { t } = useI18n();
const categories = ['access', 'security', 'sharing', 'system'] as const;
const form = ref<Record<(typeof categories)[number] | 'digestEmail', boolean> | null>(null);
const { dirty, clean } = useDirty(() => form.value);
const busy = ref(false);
const error = ref('');
const notice = ref('');
watch(dirty, (dirtyNow) => {
  if (dirtyNow) notice.value = '';
});
async function load(): Promise<void> {
  error.value = '';
  try {
    form.value = await api('GET', '/notifications/preferences');
    clean();
  } catch (e) {
    error.value = errorMessage(e, t);
  }
}
onMounted(load);
async function save(): Promise<void> {
  if (!form.value || !dirty.value || busy.value) return;
  busy.value = true;
  error.value = '';
  notice.value = '';
  try {
    await api('PUT', '/notifications/preferences', form.value);
    clean();
    notice.value = t('notifications.saved');
  } catch (e) {
    error.value = errorMessage(e, t);
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <form class="card space-y-4 p-4" data-testid="notification-preferences" @submit.prevent="save">
    <div v-if="form" class="grid gap-4 md:grid-cols-2 md:gap-6">
      <fieldset :disabled="busy" class="min-w-0 text-sm">
        <legend class="mb-2 flex items-center gap-2 font-semibold">
          <Icon name="bell" />{{ t('notifications.inApp')
          }}<InfoHint :text="t('notifications.preferencesHint')" />
        </legend>
        <div class="grid grid-cols-2 gap-x-3 gap-y-2 max-[360px]:grid-cols-1">
          <label
            v-for="category in categories"
            :key="category"
            class="flex items-center gap-2 max-sm:min-h-11"
          >
            <input
              v-model="form[category]"
              type="checkbox"
              :data-testid="`notification-pref-${category}`"
            />{{ t(`notifications.categories.${category}`) }}
          </label>
        </div>
      </fieldset>
      <fieldset :disabled="busy" class="min-w-0 text-sm">
        <legend class="mb-2 flex items-center gap-2 font-semibold">
          <Icon name="mail" />{{ t('notifications.byEmail') }}
        </legend>
        <label class="flex items-start gap-2 max-sm:min-h-11"
          ><input
            v-model="form.digestEmail"
            type="checkbox"
            aria-describedby="digest-hint"
            data-testid="notification-pref-digestEmail"
          />
          {{ t('notifications.digestEmail') }}</label
        >
        <p id="digest-hint" class="mt-1 text-xs text-slate-600 dark:text-slate-300">
          {{ t('notifications.digestHint') }}
        </p>
      </fieldset>
    </div>
    <p v-else-if="!error" role="status">{{ t('common.loading') }}</p>
    <div class="flex flex-wrap items-center gap-3">
      <button
        v-if="form"
        type="submit"
        class="btn-primary"
        :aria-busy="busy"
        :disabled="busy || !dirty"
      >
        {{ t('common.save') }}
      </button>
      <UnsavedHint :dirty="dirty" />
      <p v-if="error" role="alert" class="text-sm text-red-700 dark:text-red-300">{{ error }}</p>
      <button v-if="!form && error" type="button" class="btn" @click="load">
        {{ t('common.retry') }}
      </button>
      <p v-if="notice" role="status" class="text-sm text-emerald-800 dark:text-emerald-300">
        {{ notice }}
      </p>
    </div>
  </form>
</template>
