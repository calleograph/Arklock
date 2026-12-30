/** Очистка буфера обмена через 30 секунд после копирования — даже когда окно расширения уже закрыто. */
export const CLIP_ALARM = 'arklock-clipboard';

export const digest = async (value: string): Promise<string> =>
  Array.from(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))),
    (b) => b.toString(16).padStart(2, '0'),
  ).join('');

/** В хранилище сеанса лежит только отпечаток значения: чужое, скопированное позже, не стирается. */
export async function scheduleClear(value: string): Promise<void> {
  if (!chrome.alarms || !chrome.storage.session) return;
  await chrome.storage.session.set({ [CLIP_ALARM]: await digest(value) });
  await chrome.alarms.create(CLIP_ALARM, { delayInMinutes: 0.5 });
}

/** Выполняется на странице расширения: у сервис-воркера Chromium нет доступа к буферу. */
export async function clearIfSame(hash: string): Promise<void> {
  const box = document.body.appendChild(document.createElement('textarea'));
  box.focus();
  document.execCommand('paste');
  const current = box.value;
  box.remove();
  if (!current || (await digest(current)) !== hash) return;
  const wipe = (e: ClipboardEvent) => {
    e.clipboardData?.setData('text/plain', '');
    e.preventDefault();
  };
  document.addEventListener('copy', wipe, { once: true });
  document.execCommand('copy');
}
