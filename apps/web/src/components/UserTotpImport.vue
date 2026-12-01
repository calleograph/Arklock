<script setup lang="ts">
import { nextTick, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { api, ApiError } from '../services/api';
import { errorMessage } from '../services/helpers';
import { clearStepUp, confirmStepUp, stepUpHeaders } from '../services/stepup';
import { useAuthStore } from '../stores/auth';

const props = defineProps<{ userId: string }>();
const emit = defineEmits<{ cancel: []; done: [] }>();
const { t, te } = useI18n();
const auth = useAuthStore();
const secretInput = ref<HTMLInputElement | null>(null);
const secret = ref('');
const algorithm = ref<'SHA1' | 'SHA256'>('SHA1');
const period = ref<30 | 60>(30);
const code = ref('');
const password = ref('');
const passwordInput = ref<HTMLInputElement | null>(null);
const needPassword = ref(!stepUpHeaders());
const busy = ref(false);
const error = ref('');
onMounted(() => secretInput.value?.focus());

async function submit(): Promise<void> {
  if (busy.value || !auth.user) return;
  const cached = stepUpHeaders();
  if (!cached && !password.value) {
    needPassword.value = true;
    await nextTick();
    passwordInput.value?.focus();
    return;
  }
  busy.value = true;
  error.value = '';
  try {
    const headers = cached ?? (await confirmStepUp(auth.user, password.value));
    password.value = '';
    needPassword.value = false;
    await api(
      'POST',
      `/admin/users/${props.userId}/mfa-import`,
      { secret: secret.value, algorithm: algorithm.value, period: period.value, code: code.value },
      { headers },
    );
    secret.value = '';
    emit('done');
  } catch (e) {
    if (e instanceof ApiError && e.code === 'reauth_required') {
      clearStepUp();
      needPassword.value = true;
      void nextTick(() => passwordInput.value?.focus());
    }
    const key = e instanceof ApiError ? `adminx.totpImport.errors.${e.code}` : '';
    error.value = key && te(key) ? t(key) : errorMessage(e, t);
  } finally {
    busy.value = false;
    password.value = '';
    code.value = '';
  }
}
</script>

<template>
  <form
    class="max-w-2xl space-y-3 rounded-lg border border-slate-200 p-4 dark:border-slate-800"
    aria-labelledby="profile-mfa-import-title"
    data-testid="profile-mfa-import-form"
    @submit.prevent="submit"
  >
    <h3 id="profile-mfa-import-title" class="font-medium">{{ t('adminx.totpImport.title') }}</h3>
    <p class="max-w-prose">{{ t('adminx.totpImport.source') }}</p>
    <p class="notice notice-warn">{{ t('adminx.totpImport.shared') }}</p>
    <fieldset class="grid gap-3 sm:grid-cols-2" :disabled="busy">
      <label class="block sm:col-span-2">
        <span class="field-label">{{ t('adminx.totpImport.secret') }}</span>
        <input
          ref="secretInput"
          v-model.trim="secret"
          type="password"
          class="input font-mono"
          autocomplete="off"
          autocapitalize="off"
          spellcheck="false"
          maxlength="256"
          required
          data-testid="profile-mfa-import-secret"
        />
      </label>
      <label class="block min-w-0">
        <span class="field-label">{{ t('adminx.totpImport.algorithm') }}</span>
        <select v-model="algorithm" class="input" data-testid="profile-mfa-import-algorithm">
          <option value="SHA1">SHA-1</option>
          <option value="SHA256">SHA-256</option>
        </select>
      </label>
      <label class="block min-w-0">
        <span class="field-label">{{ t('adminx.totpImport.period') }}</span>
        <select v-model="period" class="input" data-testid="profile-mfa-import-period">
          <option :value="30">{{ t('adminx.totpImport.seconds', { n: 30 }) }}</option>
          <option :value="60">{{ t('adminx.totpImport.seconds', { n: 60 }) }}</option>
        </select>
      </label>
      <label v-if="needPassword" class="block min-w-0">
        <span class="field-label">{{ t('chief.password') }}</span>
        <input
          ref="passwordInput"
          v-model="password"
          type="password"
          class="input"
          autocomplete="current-password"
          required
          data-testid="profile-mfa-import-password"
        />
      </label>
      <label class="block min-w-0">
        <span class="field-label">{{ t('adminx.totpImport.code') }}</span>
        <input
          v-model.trim="code"
          class="input font-mono"
          inputmode="numeric"
          autocomplete="off"
          pattern="[0-9]{6}"
          maxlength="6"
          required
          data-testid="profile-mfa-import-code"
        />
      </label>
    </fieldset>
    <p v-if="error" class="notice notice-error" role="alert">{{ error }}</p>
    <div class="flex flex-wrap gap-2">
      <button
        type="submit"
        class="btn-primary"
        :disabled="busy"
        data-testid="profile-mfa-import-do"
      >
        {{ busy ? t('common.working') : t('adminx.totpImport.submit') }}
      </button>
      <button type="button" class="btn" :disabled="busy" @click="emit('cancel')">
        {{ t('common.cancel') }}
      </button>
    </div>
  </form>
</template>
