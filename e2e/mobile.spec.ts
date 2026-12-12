import { expect, test, type Page } from '@playwright/test';

const SETUP = 'e2e-setup-code-e2e-setup-code-6';
const USER = {
  email: 'mobile.user@example.com',
  name: 'Мобильный',
  password: 'mobile-master-password-1',
};

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
test.describe.configure({ mode: 'serial' });

/** Страница не должна прокручиваться вбок: широкие таблицы живут в собственных контейнерах. */
async function noHorizontalScroll(page: Page, where: string, width = 390): Promise<void> {
  const over = await page.evaluate(() => ({
    doc: document.documentElement.scrollWidth,
    // в мобильной эмуляции innerWidth растягивается под содержимое, поэтому сравниваем с заданной шириной экрана
    view: 0,
  }));
  over.view = width;
  if (over.doc > over.view + 1) {
    const offenders = await page.evaluate(
      (w) =>
        Array.from(document.querySelectorAll('body *'))
          .filter((e) => e.getBoundingClientRect().right > w + 1)
          .slice(0, 6)
          .map(
            (e) =>
              `${e.tagName.toLowerCase()}.${String(e.className).slice(0, 60)} ${Math.round(e.getBoundingClientRect().right)}`,
          ),
      width,
    );
    console.log('OFFENDERS', where, JSON.stringify(offenders));
  }
  expect(
    over.doc,
    `${where}: страница шире экрана (${over.doc} > ${over.view})`,
  ).toBeLessThanOrEqual(over.view + 1);
}

test('the installable app: manifest, icons, service worker that never stores API responses', async ({
  page,
}) => {
  await page.goto('/login');
  const manifest = await (await page.request.get('/manifest.webmanifest')).json();
  expect(manifest).toMatchObject({ display: 'standalone', start_url: '/' });
  for (const icon of manifest.icons as { src: string; sizes: string; type: string }[]) {
    const r = await page.request.get(icon.src);
    expect(r.status(), icon.src).toBe(200);
    expect(r.headers()['content-type'], icon.src).toContain(icon.type);
  }
  // значок вкладки: векторный и запасной PNG
  for (const href of ['/favicon.svg', '/icons/favicon-32.png'])
    expect((await page.request.get(href)).status(), href).toBe(200);
  await expect(page.locator('link[rel="manifest"]')).toHaveCount(1);

  // service worker регистрируется и принимает управление
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await page.reload();
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);

  // вызов API идёт мимо кэша
  await page.evaluate(() => fetch('/api/v1/auth/registration').then((r) => r.json()));
  const cached = await page.evaluate(async () => {
    const urls: string[] = [];
    for (const name of await caches.keys())
      for (const req of await (await caches.open(name)).keys())
        urls.push(new URL(req.url).pathname);
    return urls;
  });
  expect(cached.length).toBeGreaterThan(0);
  expect(cached.some((p) => p.startsWith('/api/'))).toBe(false);
});

test('every main screen fits a phone without sideways scrolling', async ({ page }) => {
  await page.goto('/');
  try {
    await page.getByTestId('name').waitFor({ timeout: 4000 });
  } catch {
    await page.getByTestId('to-register').click();
  }
  await noHorizontalScroll(page, 'регистрация');
  await page.getByTestId('email').fill(USER.email);
  await page.getByTestId('name').fill(USER.name);
  await page.getByTestId('setup-token').fill(SETUP);
  await page.getByTestId('password').fill(USER.password);
  await page.getByTestId('repeat').fill(USER.password);
  await page.getByTestId('submit').click();
  await noHorizontalScroll(page, 'ключ восстановления');
  await page.getByTestId('recovery-saved').check({ timeout: 90_000 });
  await page.getByTestId('recovery-continue').click();
  await expect(page.getByTestId('add-entry')).toBeVisible({ timeout: 90_000 });
  await noHorizontalScroll(page, 'сейф');

  await page.getByTestId('add-entry').click();
  await page
    .getByTestId('f-title')
    .fill('Очень длинное название записи для проверки переноса строк на узком экране');
  await page.getByTestId('f-username').fill('very.long.username.for.testing@example.com');
  await page.getByTestId('f-password').fill('Mobile-Secret-1234!');
  await page
    .getByTestId('f-url')
    .fill('https://example.com/a/very/long/path/that/should/not/break/the/layout?x=1');
  await noHorizontalScroll(page, 'форма записи');
  await page.getByTestId('f-save').click();
  await expect(page.getByTestId('view-title')).toBeVisible();
  await noHorizontalScroll(page, 'просмотр записи');

  // В шапке мобильного приложения должны помещаться и запрос, и список результатов.
  const search = page.getByTestId('search');
  const results = page.getByTestId('global-search-results');
  const restingWidth = (await search.boundingBox())!.width;
  await search.fill('длинное');
  await expect(page.getByTestId('global-search-result').first()).toBeVisible();
  expect((await search.boundingBox())!.width).toBeGreaterThan(restingWidth);
  expect((await results.boundingBox())!.width).toBeGreaterThan(350);
  await expect(results).toHaveCSS('background-color', /^rgb\(/);
  await noHorizontalScroll(page, 'результаты поиска');
  await search.press('Escape');
  await expect(results).toBeHidden();
  await expect(search).not.toBeFocused();
  await expect(search).toHaveValue('');

  // долгое нажатие на строку открывает меню записи; отпускание пальца не открывает карточку
  await page.getByTestId('mobile-view-list').click();
  const row = page.getByTestId('entry-row').first();
  const box = (await row.boundingBox())!;
  const at = { pointerType: 'touch', clientX: box.x + 60, clientY: box.y + 20, isPrimary: true };
  await row.dispatchEvent('pointerdown', at);
  await expect(page.getByTestId('context-menu')).toBeVisible();
  await row.dispatchEvent('pointerup', at);
  await row.dispatchEvent('click', at);
  await expect(page.getByTestId('context-menu')).toBeVisible();
  await expect(page.getByTestId('mobile-view-list')).toHaveAttribute('aria-pressed', 'true');
  await noHorizontalScroll(page, 'меню записи');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('context-menu')).toHaveCount(0);

  // запись со слабым паролем: инспектор ниже откроет по ней событие для проверки настроек сейфа
  await page.getByTestId('add-entry').click();
  await page.getByTestId('f-title').fill('Слабая запись');
  await page.getByTestId('f-password').fill('qwerty');
  await page.getByTestId('f-save').click();
  await expect(page.getByTestId('view-title')).toHaveText('Слабая запись');

  // дальше — на русском: подписи длиннее английских, и вылезающие поля видны только на нём
  await page.getByTestId('menu-toggle').click();
  await page.getByRole('button', { name: 'ru', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru');
  await page.keyboard.press('Escape');

  for (const [path, name] of [
    ['/settings', 'настройки'],
    ['/security', 'безопасность'],
    ['/admin/users', 'администрирование: пользователи'],
    ['/admin/settings', 'администрирование: настройки'],
    // разделы настроек с таблицами и формами: fieldset без min-inline-size: 0 распирал страницу
    ['/admin/settings?section=security', 'администрирование: настройки безопасности'],
    ['/admin/settings?section=storage', 'администрирование: сейфы и файлы'],
    ['/admin/backups', 'администрирование: копии'],
    ['/admin/ldap', 'администрирование: каталог'],
    ['/admin/sso', 'администрирование: SSO'],
    ['/admin/smtp', 'администрирование: почта'],
    ['/admin/updates', 'обновления'],
    ['/status', 'состояние'],
    ['/help', 'помощь'],
  ] as const) {
    // переход внутри приложения: полная перезагрузка стёрла бы ключи
    await page.evaluate((p) => {
      history.pushState({}, '', p);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }, path);
    await page.waitForTimeout(600);
    await noHorizontalScroll(page, name);
  }

  // инспектор: слабый пароль отправляется в события сейфа
  await page.evaluate(() => {
    history.pushState({}, '', '/inspector');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await page.getByTestId('btn-report').click();
  await expect(page.getByTestId('inspector-reported')).toBeVisible();
  await noHorizontalScroll(page, 'инспектор');

  // настройки сейфа: участники и строка события (статус, ответственный, история, «К записи») в ширину телефона
  await page.evaluate(() => {
    history.pushState({}, '', '/');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await page.getByTestId('vault-actions').click();
  await page.getByTestId('btn-vault-settings').click();
  await expect(page.locator('[data-testid^="signal-open-"]').first()).toBeVisible();
  await noHorizontalScroll(page, 'настройки сейфа');

  // подсказка «i»: нажатие раскрывает текст, Escape и нажатие вне подсказки закрывают
  await page.evaluate(() => {
    history.pushState({}, '', '/admin/settings');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  const hint = page.getByTestId('info-hint').first();
  await hint.click();
  await expect(page.getByRole('tooltip')).toBeVisible();
  await noHorizontalScroll(page, 'подсказка');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  await hint.click();
  await page.getByRole('heading').first().click();
  await expect(page.getByRole('tooltip')).toHaveCount(0);

  // планшет и все темы: ни одна из основных страниц не шире экрана
  await page.setViewportSize({ width: 820, height: 1100 });
  for (const theme of ['glass', 'night', 'grove', 'aurora']) {
    await page.evaluate((th) => (document.documentElement.dataset.theme = th), theme);
    for (const path of ['/help', '/admin/settings', '/settings']) {
      await page.evaluate((p) => {
        history.pushState({}, '', p);
        window.dispatchEvent(new PopStateEvent('popstate'));
      }, path);
      await page.waitForTimeout(300);
      await noHorizontalScroll(page, `планшет ${theme} ${path}`, 820);
    }
  }
});
