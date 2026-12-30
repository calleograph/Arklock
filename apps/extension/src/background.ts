import { CLIP_ALARM, clearIfSame } from './clipboard';
import { LOCK_ALARM, lock } from './store';

declare const __FIREFOX__: boolean;

async function clearClipboard(): Promise<void> {
  const hash = (await chrome.storage.session.get(CLIP_ALARM))[CLIP_ALARM] as string | undefined;
  if (!hash) return;
  await chrome.storage.session.remove(CLIP_ALARM);
  // фоновая страница Firefox имеет document; в Chromium нужен отдельный невидимый документ
  // ветка выбирается при сборке: проверка Mozilla не должна видеть отсутствующий в Firefox API
  if (__FIREFOX__) return clearIfSame(hash);
  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: [chrome.offscreen.Reason.CLIPBOARD],
    justification: 'Clear the copied secret from the clipboard',
  });
  try {
    await chrome.runtime.sendMessage({ clear: hash });
  } finally {
    await chrome.offscreen.closeDocument();
  }
}

// Автоблокировка: по сигналу таймера ключи и сессия стираются из памяти браузера.
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === LOCK_ALARM) void lock();
  if (alarm.name === CLIP_ALARM) void clearClipboard();
});

// storage.session по умолчанию недоступно контент-скриптам: расширение не раздаёт ключи страницам.
// В Firefox метода нет, а область session и так доступна только страницам расширения.
void chrome.storage.session?.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' });
