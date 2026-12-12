import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Browser, type Locator, type Page } from '@playwright/test';
import { previousTotpCode } from './support/totp';

const SETUP = 'e2e-setup-code-e2e-setup-code-3';
const ADMIN = {
  email: 'ws.admin@example.com',
  name: 'Админ',
  password: 'ws-admin-master-password-1',
};
const MEMBER = {
  email: 'ws.member@example.com',
  name: 'Участник',
  password: 'ws-member-master-password-2',
};

test.describe.configure({ mode: 'serial' });

async function register(page: Page, u: typeof ADMIN, setup?: string): Promise<void> {
  await page.goto('/');
  // для первой записи форма регистрации открывается сама; иначе переходим по ссылке
  try {
    await page.getByTestId('name').waitFor({ timeout: 4000 });
  } catch {
    await page.getByTestId('to-register').click();
  }
  await page.getByTestId('email').fill(u.email);
  await page.getByTestId('name').fill(u.name);
  if (setup) await page.getByTestId('setup-token').fill(setup);
  await page.getByTestId('password').fill(u.password);
  await page.getByTestId('repeat').fill(u.password);
  await page.getByTestId('submit').click();
  await page.getByTestId('recovery-saved').check({ timeout: 90_000 });
  await page.getByTestId('recovery-continue').click();
  await expect(page.getByTestId('vault-select')).toBeVisible({ timeout: 90_000 });
  // первому администратору сейф организации создаётся при регистрации; остальным доступ выдают позже
  if (setup) await expect(page.getByTestId('add-entry')).toBeVisible({ timeout: 90_000 });
}

async function login(page: Page, u: typeof ADMIN): Promise<void> {
  await page.goto('/login');
  await page.getByTestId('email').fill(u.email);
  await page.getByTestId('password').fill(u.password);
  await page.getByTestId('submit').click();
  await expect(page.getByTestId('vault-select')).toBeVisible({ timeout: 90_000 });
}

async function addEntry(
  page: Page,
  f: { title: string; username?: string; password?: string; url?: string },
) {
  await page.getByTestId('add-entry').click();
  await page.getByTestId('f-title').fill(f.title);
  if (f.username) await page.getByTestId('f-username').fill(f.username);
  if (f.password) await page.getByTestId('f-password').fill(f.password);
  if (f.url) await page.getByTestId('f-url').fill(f.url);
  await page.getByTestId('f-save').click();
  await expect(page.getByTestId('view-title')).toHaveText(f.title);
}

async function newFolder(page: Page, name: string): Promise<void> {
  await page.getByTestId('btn-new-folder').click();
  await page.getByTestId('name-input').fill(name);
  await page.getByTestId('name-ok').click();
  await expect(page.getByTestId('branch-row').filter({ hasText: name })).toBeVisible();
}

const FILE_TEXT = 'СЕКРЕТНОЕ СОДЕРЖИМОЕ ФАЙЛА 7731';
const BLOB_DIR = path.resolve('test-results', 'blobs-workspace');

/** Все файлы хранилища вложений: ни один не должен содержать открытый текст или имя файла. */
function storedFiles(dir = BLOB_DIR): string[] {
  const out: string[] = [];
  for (const n of readdirSync(dir)) {
    const p = path.join(dir, n);
    if (statSync(p).isDirectory()) out.push(...storedFiles(p));
    else out.push(p);
  }
  return out;
}

async function downloadText(page: Page): Promise<string> {
  await page.getByTestId('tab-files').click();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByTestId('file-download').click(),
  ]);
  expect(download.suggestedFilename()).toBe('договор.txt');
  return readFileSync((await download.path())!, 'utf8');
}

/** Крупный файл у предела записи (10 МБ): загрузка и скачивание порциями, содержимое совпадает побайтно (проверка SHA-256). */
async function bigFileRoundTrip(page: Page): Promise<void> {
  const size = 9 * 1024 * 1024 + 320;
  const buf = Buffer.alloc(size);
  for (let i = 0; i < size; i += 4) buf.writeUInt32LE((i * 2654435761) >>> 0, i);
  const want = createHash('sha256').update(buf).digest('hex');
  await page.getByTestId('tab-files').click();
  await page
    .getByTestId('file-input')
    .setInputFiles({ name: 'big.bin', mimeType: 'application/octet-stream', buffer: buf });
  await expect(page.getByTestId('file-row').filter({ hasText: 'big.bin' })).toBeVisible({
    timeout: 180_000,
  });
  const row = page.getByTestId('file-row').filter({ hasText: 'big.bin' });
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 180_000 }),
    row.getByTestId('file-download').click(),
  ]);
  expect(download.suggestedFilename()).toBe('big.bin');
  const got = readFileSync((await download.path())!);
  expect(got.length).toBe(size);
  expect(createHash('sha256').update(got).digest('hex')).toBe(want);
  // удалить, чтобы не мешать дальнейшим шагам (ротация перешифровывает все файлы)
  await row.getByTestId('file-remove').click();
  await row.getByTestId('file-remove').click();
  await expect(page.getByTestId('file-row').filter({ hasText: 'big.bin' })).toHaveCount(0);
}

let adminPage: Page;
let memberPage: Page;
let sharedLink = '';

test('administrator builds a structure and works with entries', async ({ browser }) => {
  adminPage = await (await browser.newContext({ acceptDownloads: true })).newPage();
  const page = adminPage;
  // ошибки интерфейса (исключения, ошибки Vue в консоли) проваливают сценарий; ожидаемые ответы 4xx — нет
  const problems: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error' && !m.text().startsWith('Failed to load resource'))
      problems.push(m.text());
  });
  page.on('pageerror', (e) => problems.push(String(e)));
  await register(page, ADMIN, SETUP);

  // папки и вложенность
  await newFolder(page, 'Финансы');
  await page
    .getByTestId('branch-row')
    .getByRole('button', { name: 'Финансы', exact: true })
    .click();
  await newFolder(page, 'Банки');
  await page.getByTestId('branch-row').getByRole('button', { name: 'Банки', exact: true }).click();

  // запись типа «сервер» с TOTP, генератором, дополнительным полем и метками
  await page.getByTestId('add-entry').click();
  await page.getByTestId('f-kind-server').click();
  await page.getByTestId('f-title').fill('Сервер банка');
  await page.getByTestId('f-username').fill('root');
  await page.getByTestId('btn-generate').click();
  await expect(page.getByTestId('strength')).toBeVisible();
  const generated = await page.getByTestId('f-password').inputValue();
  expect(generated).toHaveLength(20);
  await page.getByTestId('f-more').evaluate((d) => ((d as HTMLDetailsElement).open = true));
  await page.getByTestId('f-totp').fill('JBSWY3DPEHPK3PXP');
  await page.getByTestId('btn-add-field-text').click();
  await page.getByTestId('field-name-0').fill('IP');
  await page.getByTestId('field-value-0').fill('203.0.113.7');
  await page.getByTestId('btn-add-field-text').click();
  await page.getByTestId('field-name-1').fill('PIN');
  await page.getByTestId('field-type-password-1').click();
  await expect(page.getByTestId('field-value-1')).toHaveAttribute('type', 'password');
  await page.getByTestId('field-value-1').fill('4242');
  // многострочное поле и поле TOTP; TOTP поднимается над многострочным
  await page.getByTestId('btn-add-field-text').click();
  await page.getByTestId('field-name-2').fill('Маршрут');
  await page.getByTestId('field-type-multiline-2').click();
  await page.getByTestId('field-value-2').fill('шлюз 203.0.113.1\nрезерв 203.0.113.2');
  await page.getByTestId('btn-add-field-text').click();
  await page.getByTestId('field-name-3').fill('Второй ключ');
  await page.getByTestId('field-type-totp-3').click();
  await expect(page.getByTestId('field-value-3')).toHaveAttribute('type', 'password');
  await page.getByTestId('field-value-3').fill('not a secret!');
  await page.getByTestId('field-up-3').click();
  await expect(page.getByTestId('field-name-2')).toHaveValue('Второй ключ');
  await page.getByTestId('f-tags').fill('prod, bank');
  await page.getByTestId('f-save').click();
  await expect(page.getByTestId('form-error')).toBeVisible(); // неверный секрет TOTP в поле не сохраняется
  await page.getByTestId('field-value-2').fill('GEZDGNBVGY3TQOJQ');
  await page.getByTestId('f-save').click();
  await expect(page.getByTestId('view-title')).toHaveText('Сервер банка');
  await expect(page.getByTestId('view-totp')).toHaveText(/^\d{6}$/);
  await expect(page.getByTestId('field-totp-2')).toHaveText(/^\d{6}$/);
  await expect(page.getByText('резерв 203.0.113.2')).toBeVisible();

  // запись лежит в выбранной папке «Банки»
  await expect(page.getByTestId('entry-row').first()).toContainText('Финансы / Банки');

  // поиск и фильтр по метке
  await addEntry(page, {
    title: 'Почта',
    username: 'me@example.com',
    password: 'Tr0ub4dor&3-qq',
    url: 'https://mail.example.com',
  });
  await page.getByTestId('search').fill('сервер');
  await expect(page.getByTestId('entry-row')).toHaveCount(1);
  await page.getByTestId('search').fill('mail.example');
  await expect(page.getByTestId('entry-row')).toHaveCount(1);
  await page.getByTestId('search').fill('');
  await page.getByTestId('kind-filter').selectOption('server');
  await expect(page.getByTestId('entry-row')).toHaveCount(1);
  await page.getByTestId('kind-filter').selectOption('');
  await expect(page.getByTestId('entry-row')).toHaveCount(2);

  // избранное
  await page.getByTestId('entry-row').filter({ hasText: 'Почта' }).click();
  await page.getByTestId('btn-pin').click();
  await page.getByTestId('scope-favorites').click();
  await expect(page.getByTestId('entry-row')).toHaveCount(1);
  await page.getByTestId('scope-all').click();
  await expect(page.getByTestId('entry-row')).toHaveCount(2);

  // история изменений и возврат версии
  await page.getByTestId('entry-row').filter({ hasText: 'Почта' }).click();
  await page.getByTestId('btn-edit').click();
  await page.getByTestId('f-password').fill('Second-Password-9!x');
  await page.getByTestId('f-save').click();
  await expect(page.getByTestId('view-title')).toHaveText('Почта');
  await page.getByTestId('tab-journal').click();
  // открытие карточки — отдельное событие журнала, отмеченное как сообщённое клиентом
  await expect(
    page.getByTestId('entry-journal-row').filter({ hasText: 'Card opened' }).first(),
  ).toBeVisible();
  await page.getByTestId('tab-history').click();
  await expect(page.getByTestId('history-row')).toHaveCount(1);
  await page.getByTestId('btn-revert').click();
  await expect(page.getByTestId('btn-revert')).toHaveCount(0);
  await page.getByTestId('tab-details').click();
  await page.getByTestId('btn-reveal').click();
  await expect(page.getByTestId('view-password')).toHaveText('Tr0ub4dor&3-qq');

  // корзина и восстановление
  await page.getByTestId('entry-actions').click();
  await page.getByTestId('btn-trash').click();
  await expect(page.getByTestId('entry-row')).toHaveCount(1);
  await page.getByTestId('scope-trash').click();
  await expect(page.getByTestId('entry-row')).toHaveCount(1);
  await page.getByTestId('entry-row').click();
  await page.getByTestId('restore-entry').click();
  await page.getByTestId('scope-all').click();
  await expect(page.getByTestId('entry-row')).toHaveCount(2);

  // связь записей: в карточке появляется переход к другой записи, он открывает её
  await page.getByTestId('entry-row').first().click();
  const firstTitle = await page.getByTestId('view-title').innerText();
  await page.getByTestId('btn-edit').click();
  await page.getByTestId('f-more').evaluate((d) => ((d as HTMLDetailsElement).open = true));
  await page.getByTestId('f-link-select').selectOption({ index: 1 });
  await page.getByTestId('btn-add-link').click();
  await page.getByTestId('f-save').click();
  await expect(page.getByTestId('link-open')).toHaveCount(1);
  await page.getByTestId('link-open').click();
  await expect(page.getByTestId('view-title')).not.toHaveText(firstTitle);

  // архив: запись уходит из обычного списка и возвращается
  await page.getByTestId('btn-archive').click();
  await expect(page.getByTestId('entry-row')).toHaveCount(1);
  await page.getByTestId('scope-archive').click();
  await expect(page.getByTestId('entry-row')).toHaveCount(1);
  await page.getByTestId('entry-row').click();
  await page.getByTestId('btn-archive').click();
  await expect(page.getByTestId('entry-row')).toHaveCount(0);
  await page.getByTestId('scope-all').click();
  await expect(page.getByTestId('entry-row')).toHaveCount(2);

  // массовое перемещение
  await page.getByTestId('select-all').check();
  await page.getByTestId('bulk-target').selectOption({ label: 'Финансы' });
  await page.getByTestId('bulk-move').click();
  await page
    .getByTestId('branch-row')
    .getByRole('button', { name: 'Финансы', exact: true })
    .click();
  await expect(page.getByTestId('entry-row')).toHaveCount(2);

  // архив папки: все её записи уходят в архив одним действием и возвращаются так же
  await page.getByTestId('folder-menu-Финансы').click();
  await page.getByTestId('folder-archive').click();
  await expect(page.getByTestId('entry-row')).toHaveCount(0);
  await page.getByTestId('scope-archive').click();
  await expect(page.getByTestId('entry-row')).toHaveCount(2);
  await page.getByTestId('folder-menu-Финансы').click();
  await page.getByTestId('folder-unarchive').click();
  await expect(page.getByTestId('entry-row')).toHaveCount(0);
  await page.getByTestId('scope-all').click();

  // подпапка из меню папки создаётся внутри неё (вложенность без искусственного предела)
  await page.getByTestId('folder-menu-Банки').click();
  await page.getByTestId('folder-subfolder').click();
  await page.getByTestId('name-input').fill('Production');
  await page.getByTestId('name-ok').click();
  const prod = page.getByTestId('branch-row').filter({ hasText: 'Production' });
  await expect(prod).toBeVisible();
  // отступ больше, чем у родителя: папка вложена, а не создана в корне
  const pad = (l: typeof prod) => l.evaluate((el) => parseInt(getComputedStyle(el).paddingLeft));
  expect(await pad(prod)).toBeGreaterThan(
    await pad(page.getByTestId('branch-row').filter({ hasText: 'Банки' }).first()),
  );

  // значок папки: выбор из каталога с цветом, хранится зашифрованным и виден после F5
  await page.getByTestId('folder-menu-Банки').click();
  await page.getByTestId('folder-icon').click();
  await page.getByTestId('icon-search').fill('банк');
  await page.getByTestId('icon-bank').click();
  await page.getByTestId('icon-color-green').click();
  await page.getByTestId('folder-icon-save').click();
  const bankIcon = page
    .getByTestId('branch-row')
    .filter({ hasText: 'Банки' })
    .first()
    .getByTestId('object-icon')
    .locator('svg');
  await expect(bankIcon).toHaveClass(/text-emerald/);
  await page.reload();
  await expect(bankIcon).toHaveClass(/text-emerald/, { timeout: 30_000 });

  // значок записи — в её зашифрованных данных; виден в списке
  await page.getByTestId('entry-row').filter({ hasText: 'Почта' }).click();
  await page.getByTestId('btn-edit').click();
  await page.getByTestId('f-icon').click();
  await page.getByTestId('icon-mail').click();
  await page.getByTestId('f-save').click();
  await expect(
    page
      .getByTestId('entry-row')
      .filter({ hasText: 'Почта' })
      .getByTestId('object-icon')
      .locator('svg'),
  ).toBeVisible();

  // меню записи по правой кнопке: избранное без открытия карточки. «Почта» уже в избранном
  // (отмечена выше), поэтому пункт сначала убирает её оттуда, а повторный — возвращает
  const mailRow = page.getByTestId('entry-row').filter({ hasText: 'Почта' });
  await mailRow.click({ button: 'right' });
  await expect(page.getByTestId('context-menu')).toBeVisible();
  await expect(page.getByTestId('ctx-pin')).toHaveText(/Убрать|Remove/);
  await page.getByTestId('ctx-pin').click();
  await expect(page.getByTestId('context-menu')).toHaveCount(0);
  await page.getByTestId('scope-favorites').click();
  await expect(mailRow).toHaveCount(0);
  await page.getByTestId('scope-all').click();
  await mailRow.click({ button: 'right' });
  await expect(page.getByTestId('ctx-pin')).toHaveText(/В избранное|Add to/);
  await page.getByTestId('ctx-pin').click();
  await page.getByTestId('scope-favorites').click();
  await expect(mailRow).toHaveCount(1);
  await page.getByTestId('scope-all').click();
  // «Изменить» из меню открывает форму записи сразу
  await mailRow.click({ button: 'right' });
  await page.getByTestId('ctx-edit').click();
  await expect(page.getByTestId('f-title')).toHaveValue('Почта');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('entry-form')).toHaveCount(0);

  // сводка сейфа: показатель ведёт к отфильтрованному списку, фильтр в адресе и сбрасывается
  await addEntry(page, { title: 'Слабый доступ', username: 'w', password: '123456' });
  await page.goto('/');
  // доля паролей без проблем: слабый пароль есть — не 100 %, утечки не проверялись — сказано
  await expect(page.getByTestId('overview-health')).toContainText(/\d+%/);
  await expect(page.getByTestId('overview-health')).not.toContainText('100%');
  await expect(page.getByTestId('overview-health')).toContainText(
    /без проверки утечек|breaches not checked/,
  );
  await page.getByTestId('overview-weak').click();
  await expect(page.getByTestId('issue-filter')).toBeVisible();
  await expect(page).toHaveURL(/issue=weak/);
  await expect(page.getByTestId('entry-row')).toHaveCount(1);
  await expect(page.getByTestId('entry-row')).toContainText('Слабый доступ');
  await page.getByTestId('issue-filter-clear').click();
  await expect(page.getByTestId('issue-filter')).toHaveCount(0);
  expect(await page.getByTestId('entry-row').count()).toBeGreaterThan(1);

  // метка проблемы в строке; копия записи из меню, затем корзина и удаление навсегда из меню
  const weakRow = page.getByTestId('entry-row').filter({ hasText: 'Слабый доступ' });
  await expect(weakRow.getByTestId('row-issue')).toBeVisible();
  await weakRow.click({ button: 'right' });
  await page.getByTestId('ctx-clone').click();
  await expect(page.getByTestId('f-title')).toHaveValue(/^Слабый доступ \(/);
  await page.getByTestId('f-save').click();
  const copyRow = page.getByTestId('entry-row').filter({ hasText: /Слабый доступ \(/ });
  await expect(copyRow).toHaveCount(1);
  await expect(copyRow.getByTestId('row-issue')).toBeVisible();
  await copyRow.click({ button: 'right' });
  await page.getByTestId('ctx-trash').click();
  await expect(copyRow).toHaveCount(0);
  await page.getByTestId('scope-trash').click();
  await copyRow.click({ button: 'right' });
  page.once('dialog', (d) => void d.accept());
  await page.getByTestId('ctx-purge').click();
  await expect(copyRow).toHaveCount(0);
  await page.getByTestId('scope-all').click();

  // «Новая запись в этой папке» из меню другой папки: форма открывается и остаётся открытой
  await page.getByTestId('folder-menu-Банки').click();
  await page.getByTestId('folder-add-entry').click();
  await page.getByTestId('f-title').fill('Запись в папке');
  await page.getByTestId('f-save').click();
  await expect(page.getByTestId('view-title')).toHaveText('Запись в папке');
  await expect(page.getByTestId('entry-row').filter({ hasText: 'Запись в папке' })).toContainText(
    'Банки',
  );
  // щелчок по уже выбранной папке закрывает запись и показывает панель папки
  await page.getByTestId('branch-row').filter({ hasText: 'Банки' }).first().click();
  await expect(page.getByTestId('folder-panel')).toBeVisible();
  // «Структура» предлагается для папки (не для записи): видеть и сдавать, не читая
  await page.getByTestId('folder-tab-access').click();
  await page.getByTestId('grant-open').click();
  await expect(page.getByTestId('grant-level').locator('option[value="structure"]')).toHaveCount(1);
  await page
    .getByTestId('grant-dialog')
    .getByRole('button', { name: /Отмена|Cancel/ })
    .click();
  await page.getByTestId('scope-all').click();

  // избранная папка: видна в «Избранном» и переживает перезагрузку; оттуда открывается
  await page.getByTestId('folder-menu-Банки').click();
  await page.getByTestId('folder-pin').click();
  await page.getByTestId('scope-favorites').click();
  await expect(page.getByTestId('favorite-folder-Банки')).toBeVisible();
  await page.reload();
  await page.getByTestId('scope-favorites').click({ timeout: 60_000 });
  await page.getByTestId('favorite-folder-Банки').click();
  await expect(page.getByTestId('folder-panel')).toBeVisible();
  await page.getByTestId('folder-menu-Банки').click();
  await page.getByTestId('folder-pin').click();
  await page.getByTestId('scope-favorites').click();
  await expect(page.getByTestId('favorite-folders')).toHaveCount(0);
  await page.getByTestId('scope-all').click();

  // папка удалена вместе с записью: в корзине у записи виден прежний путь
  await newFolder(page, 'Удаляемая');
  await page.getByTestId('folder-menu-Удаляемая').click();
  await page.getByTestId('folder-add-entry').click();
  await page.getByTestId('f-title').fill('Запись удаляемой папки');
  await page.getByTestId('f-save').click();
  await expect(page.getByTestId('view-title')).toHaveText('Запись удаляемой папки');
  await page.getByTestId('folder-menu-Удаляемая').click();
  page.once('dialog', (d) => void d.accept());
  await page.getByTestId('folder-delete').click();
  await page.getByTestId('scope-trash').click();
  await expect(
    page.getByTestId('entry-row').filter({ hasText: 'Запись удаляемой папки' }),
  ).toContainText('Удаляемая');
  await page.getByTestId('scope-all').click();
  expect(problems).toEqual([]);
});

test('a one-time link opens once, anonymously', async ({ browser }) => {
  const page = adminPage;
  await page.getByTestId('entry-row').filter({ hasText: 'Почта' }).click();
  await page.getByTestId('tab-access').click();
  await page.getByTestId('tab-share').click();
  await page.getByTestId('share-views').selectOption('1');
  // кнопка включается, когда форма готова; без ожидания клик мог попасть в отрисовку вкладки
  await expect(page.getByTestId('btn-create-link')).toBeEnabled();
  await page.getByTestId('btn-create-link').click();
  sharedLink = (await page.getByTestId('share-link').textContent())!.trim();
  expect(sharedLink).toMatch(/\/h\/[0-9a-f-]{36}#[A-Za-z0-9_-]{43}$/);

  const guest = await (await browser.newContext()).newPage();
  await guest.goto(sharedLink);
  await guest.getByTestId('handoff-open').click();
  await expect(guest.getByTestId('handoff-username')).toHaveText('me@example.com');
  const second = await (await browser.newContext()).newPage();
  await second.goto(sharedLink);
  await expect(second.getByTestId('handoff-gone')).toBeVisible();
  // использованная ссылка и без ключа говорит, что она недействительна
  const bare = await (await browser.newContext()).newPage();
  await bare.goto(sharedLink.split('#')[0]!);
  await expect(bare.getByTestId('handoff-gone')).toBeVisible();

  // ссылка на 3 просмотра с окном 5 минут после первого открытия: получатель видит условие и открывает дважды
  await page.getByTestId('share-views').selectOption('3');
  await page.getByTestId('share-window').selectOption('5');
  await page.getByTestId('btn-create-link').click();
  await expect(page.getByTestId('share-link')).not.toHaveText(sharedLink);
  const windowed = (await page.getByTestId('share-link').textContent())!.trim();
  // действующая ссылка без ключа (скопирована не целиком) не открывается
  const cut = await (await browser.newContext()).newPage();
  await cut.goto(windowed.split('#')[0]!);
  await expect(cut.getByTestId('handoff-bad')).toBeVisible();
  for (let i = 0; i < 2; i++) {
    const g = await (await browser.newContext()).newPage();
    await g.goto(windowed);
    await expect(g.getByTestId('handoff-window')).toContainText('5');
    await g.getByTestId('handoff-open').click();
    await expect(g.getByTestId('handoff-username')).toHaveText('me@example.com');
  }
});

test('send a secret: the section in the header, a link, a mail scanner, a lost response, reload and revoke', async ({
  browser,
}) => {
  const page = adminPage;
  await page.getByTestId('header-send').click();
  await expect(page.getByTestId('send-form')).toBeVisible();
  await expect(page.getByTestId('send-lifetime')).toHaveValue('30');
  await expect(page.getByTestId('send-opens')).toHaveValue('1');
  await page.getByTestId('send-submit').click();
  await expect(page.getByTestId('send-error')).toBeVisible();
  await page.getByTestId('send-purpose').fill('Пароль для Wi-Fi гостей');
  await page.getByTestId('send-password').fill('Guest-Synthetic-5521');
  await page.getByTestId('send-login').fill('guest');
  await page.getByTestId('send-submit').click();
  const link = await page.getByTestId('send-link').inputValue();
  expect(link).toMatch(/\/h\/[0-9a-f-]{36}#[A-Za-z0-9_-]{43}$/);

  // почтовый сканер загружает страницу, но не нажимает кнопку — открытие не расходуется
  const scanner = await browser.newContext();
  await (await scanner.newPage()).goto(link);
  await scanner.close();

  const recipient = await (await browser.newContext()).newPage();
  await recipient.goto(link);
  await expect(recipient.getByTestId('handoff-open')).toBeVisible();
  expect(recipient.url()).not.toContain('#');
  // сервер засчитал открытие, но ответ не дошёл; страницу обновили — тот же браузер получает секрет
  let dropped = false;
  await recipient.route('**/handoffs/*/open', async (route) => {
    if (dropped) return route.continue();
    dropped = true;
    await route.fetch();
    await route.abort('connectionreset');
  });
  await recipient.getByTestId('handoff-open').click();
  await expect(recipient.getByTestId('handoff-error')).toBeVisible();
  await recipient.reload();
  await expect(recipient.getByTestId('handoff-username')).toHaveText('guest');
  await recipient.getByTestId('handoff-show').click();
  await expect(recipient.getByTestId('handoff-password')).toHaveText('Guest-Synthetic-5521');
  // ещё раз — ссылка использована, и любой другой получатель видит то же
  await recipient.reload();
  await expect(recipient.getByTestId('handoff-gone')).toBeVisible();
  const other = await (await browser.newContext()).newPage();
  await other.goto(link);
  await expect(other.getByTestId('handoff-gone')).toBeVisible();

  // отзыв: активная ссылка перестаёт открываться, в списке — «Отозванные»
  await page.getByTestId('send-another').click();
  await page.getByTestId('send-purpose').fill('Временный пароль VPN');
  await page.getByTestId('send-password').fill('Vpn-Synthetic-8812');
  await page.getByTestId('send-lifetime').selectOption('1440');
  await page.getByTestId('send-opens').selectOption('3');
  await page.getByTestId('send-submit').click();
  const revoked = await page.getByTestId('send-link').inputValue();
  await page.getByTestId('send-another').click();
  await page.getByTestId('send-tab-used').click();
  await expect(page.getByTestId('send-list')).toContainText('Пароль для Wi-Fi гостей');
  await page.getByTestId('send-tab-active').click();
  page.once('dialog', (d) => void d.accept());
  await page.getByTestId('send-revoke-Временный пароль VPN').click();
  await page.getByTestId('send-tab-revoked').click();
  await expect(page.getByTestId('send-list')).toContainText('Временный пароль VPN');
  const late = await (await browser.newContext()).newPage();
  await late.goto(revoked);
  await expect(late.getByTestId('handoff-gone')).toBeVisible();
  await page.getByTestId('menu-toggle').click();
  await page.getByTestId('menu-vault').click();
});

test('import (CSV), encrypted export and the security inspector', async () => {
  const page = adminPage;
  // «Импорт и экспорт» — раздел администрирования для главного администратора, в пользовательском меню его нет
  await page.getByTestId('menu-toggle').click();
  await expect(page.getByTestId('menu-transfer')).toHaveCount(0);
  await page.getByTestId('menu-full').click();
  await page.getByTestId('admin-tab-transfer').click();
  await expect(page.getByTestId('admin-nav')).toBeVisible();
  await expect(page.getByTestId('transfer-page')).toBeVisible();
  const csv =
    'title,username,password,url,folder\n"Wi-Fi 1",guest,password,,Офис\n"Wi-Fi 2",guest,password,,Офис\n"Wi-Fi 1",guest,password,,Офис\n"VPN",me,Zq8!vN3#xLp0wRt5,https://vpn.example.com,Офис\n';
  await page
    .getByTestId('import-file')
    .setInputFiles({ name: 'passwords.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await expect(page.getByTestId('import-preview')).toContainText('4');
  // заголовки определены сами
  await expect(page.getByTestId('import-header')).toBeChecked();
  await page.getByTestId('import-run').click();
  await expect(page.getByTestId('import-report')).toContainText(/Создано: 3|Created: 3/, {
    timeout: 60_000,
  });
  await page.getByTestId('tab-export').click();
  // пароль архива создан сам: 30 знаков, все виды символов, его можно скопировать и пересоздать
  const pass1 = await page.getByTestId('export-pass').inputValue();
  expect(pass1).toHaveLength(30);
  expect(pass1).toMatch(/[A-Z]/);
  expect(pass1).toMatch(/[a-z]/);
  expect(pass1).toMatch(/[0-9]/);
  expect(pass1).toMatch(/[!@#$%^&*\-_=+?]/);
  await page.getByTestId('export-regenerate').click();
  const pass = await page.getByTestId('export-pass').inputValue();
  expect(pass).not.toBe(pass1);
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByTestId('export-run').click(),
  ]);
  const archive = await download.path();
  const text = readFileSync(archive!, 'utf8');
  expect(JSON.parse(text).format).toBe('arklock-encrypted');
  expect(text).not.toContain('Tr0ub4dor');
  expect(text).not.toContain('vpn.example.com');
  expect(text).not.toContain(pass);
  await expect(page.getByTestId('export-report')).toContainText(/записей|entries/);
  // открытый экспорт требует явного подтверждения
  await page.getByTestId('export-format').selectOption('csv');
  await expect(page.getByTestId('export-run')).toBeDisabled();
  await page.getByTestId('export-confirm').check();
  await expect(page.getByTestId('export-run')).toBeEnabled();

  // полученный архив: с неверным паролем не открывается, с верным — читается
  await page.getByTestId('tab-import').click();
  await page.getByTestId('import-file').setInputFiles(archive!);
  await page.getByTestId('import-pass').fill(pass1);
  await page.getByTestId('import-decrypt').click();
  await expect(page.getByTestId('transfer-error')).toBeVisible();
  await expect(page.getByTestId('import-preview')).toHaveCount(0);
  await page.getByTestId('import-pass').fill(pass);
  await page.getByTestId('import-decrypt').click();
  await expect(page.getByTestId('import-preview')).toContainText(
    /Найдено записей: \d+|Entries found: \d+/,
  );
  await page.getByTestId('menu-toggle').click();
  await page.getByTestId('menu-vault').click();

  // инспектор: слабый пароль «password» найден локально, без отправки паролей
  const bodies: string[] = [];
  page.on('request', (r) => r.postData() && bodies.push(r.postData()!));
  await page.getByTestId('vault-actions').click();
  await page.getByTestId('btn-inspector').click();
  await expect(page.getByTestId('count-weak')).not.toHaveText('0');
  await expect(page.getByTestId('count-reused')).toHaveText('2');
  expect(bodies.join('')).not.toContain('Zq8!vN3');

  const repeated = page.getByTestId('filter-reused');
  await repeated.focus();
  await repeated.press('Enter');
  await expect(repeated).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('issues-list').locator('li')).toHaveCount(2);
  await page.getByTestId('inspector-reset').click();
  await expect(repeated).toHaveAttribute('aria-pressed', 'false');
  // Никаких внешних запросов. Прежний успех не переживает неудачную повторную проверку.
  const ranges = '**/api/v1/security/range/*';
  await page.route(ranges, (r) =>
    r.fulfill({ status: 200, contentType: 'text/plain', body: '0'.repeat(35) + ':0' }),
  );
  await page.getByTestId('btn-breach').click();
  await expect(page.getByTestId('count-compromised')).toHaveText('0', { timeout: 15000 });
  await page.unroute(ranges);
  await page.route(ranges, (r) =>
    r.fulfill({ status: 503, json: { error: { code: 'range_unavailable' } } }),
  );
  await page.getByTestId('btn-breach').click();
  await expect(page.getByTestId('breach-error')).toBeVisible();
  await expect(page.getByTestId('count-compromised')).not.toHaveText('0');
  await page.unroute(ranges);
  await page.route(
    '**/api/v1/vaults/*/signals',
    (route) => route.fulfill({ status: 409, json: { error: { code: 'stale_report' } } }),
    { times: 1 },
  );
  await page.getByTestId('btn-report').click();
  await expect(page.getByTestId('report-error')).toBeVisible();
  await page.getByTestId('report-error').getByRole('button').click();
  await expect(page.getByTestId('inspector-summary')).toBeVisible();

  const sent = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/signals'));
  // отчёт администраторам: события в настройках сейфа, у события — история с риском и создателем
  await page.getByTestId('btn-report').click();
  await expect(page.getByTestId('inspector-reported')).toBeVisible();
  const report = (await sent).postDataJSON();
  expect(report.checkedTypes).not.toContain('compromised');
  expect(Object.keys(report.versions).length).toBeGreaterThanOrEqual(3);
  expect(JSON.stringify(report)).not.toMatch(/Zq8!vN3|Wi-Fi|vpn.example.com/);
  await page.getByRole('button', { name: /Назад|Back/ }).click();
  await page.getByTestId('vault-actions').click();
  await page.getByTestId('btn-vault-settings').click();
  const firstSignal = page.getByTestId('signals-list').locator('li').first();
  await expect(firstSignal).toContainText(/риск|risk/);
  await firstSignal.locator('[data-testid^="signal-history-"]').click();
  await expect(firstSignal.getByTestId('signal-history')).toContainText(/Создано|Created/);
  await page.getByTestId('menu-toggle').click();
  await page.getByTestId('menu-vault').click();
});

test('notification settings keep email opt-in separate and inbox actions preserve the list', async () => {
  const page = adminPage;
  const id = (key: string) => page.getByTestId(key);
  await id('notification-bell').click();
  await id('notification-settings').click();
  const subscription = id('notification-pref-digestEmail');
  await expect(subscription).not.toBeChecked();
  const save = id('notification-preferences').getByRole('button', { name: /Сохранить|Save/ });
  await expect(save).toBeDisabled();
  await subscription.check();
  await expect(id('notification-preferences').getByTestId('unsaved-hint')).toBeVisible();
  await save.click();
  await expect(id('notification-preferences').getByRole('status')).toBeVisible();
  await id('notification-settings').click();
  const first = id('notification-row').first();
  await first.getByTestId('notification-read').click();
  await expect(first.getByTestId('notification-read')).toHaveAccessibleName(
    /Не прочитано|Mark unread/,
  );
  await first.getByTestId('notification-archive').click();
  await id('notifications-view-archived').click();
  await first.getByTestId('notification-archive').click();
  await expect(id('notification-row')).toHaveCount(0);
  await page.getByRole('link', { name: /^Arklock / }).click();
  await expect(id('vault-select')).toBeVisible();
  await id('notification-bell').click();
  await id('notification-settings').click();
  await expect(subscription).toBeChecked();
  await subscription.uncheck();
  await save.click();
  await expect(id('notification-preferences').getByRole('status')).toBeVisible();
  await page.getByRole('link', { name: /^Arklock / }).click();
  await expect(id('vault-select')).toBeVisible();
});

test('transfer keeps nested folders, TOTP, extra fields and attachments across vaults', async () => {
  const page = adminPage;
  const deep = ['Уровень 1', 'Уровень 2', 'Уровень 3', 'Уровень 4', 'Уровень 5'];
  const branches = deep.map((name, i) => ({
    id: `b${i}`,
    parentId: i ? `b${i - 1}` : null,
    name,
    icon: i === 4 ? { kind: 'catalog', id: 'server', color: 'blue' } : undefined,
  }));
  const entry = (title: string, over: object, branchId: string | null) => ({
    kind: 'login',
    title,
    username: 'u',
    password: 'Zq8!vN3#xLp0wRt5',
    url: 'https://srv.example.com',
    notes: '',
    totp: '',
    fields: [],
    tags: ['синтетика'],
    branchId,
    ...over,
  });
  const doc = {
    format: 'arklock-export',
    version: 2,
    exportedAt: new Date().toISOString(),
    vaults: [
      {
        name: 'Серверы',
        branches,
        entries: [
          entry(
            'Глубокий сервер',
            {
              totp: 'JBSWY3DPEHPK3PXP',
              fields: [{ name: 'Порт SSH', value: '2222', secret: false }],
              attachments: [
                {
                  name: 'note.txt',
                  type: 'text/plain',
                  data: Buffer.from('hello-attachment').toString('base64'),
                },
              ],
            },
            'b4',
          ),
        ],
      },
      { name: 'Склад', branches: [], entries: [entry('Сканер', {}, null)] },
    ],
  };
  await page.getByTestId('menu-toggle').click();
  await page.getByTestId('menu-full').click();
  await page.getByTestId('admin-tab-transfer').click();
  await page.getByTestId('import-file').setInputFiles({
    name: 'synthetic.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(doc)),
  });
  await expect(page.getByTestId('import-preview')).toContainText(/вложений: 1|attachments: 1/);
  await page.getByTestId('import-run').click();
  await expect(page.getByTestId('import-report')).toContainText(/Создано: 2|Created: 2/, {
    timeout: 90_000,
  });
  // обратная выгрузка всех доступных сейфов открытым JSON: структура и вложение на месте
  await page.getByTestId('tab-export').click();
  await page.getByTestId('export-mode-all').check();
  await page.getByTestId('export-format').selectOption('json');
  await page.getByTestId('export-confirm').check();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByTestId('export-run').click(),
  ]);
  const out = JSON.parse(readFileSync((await download.path())!, 'utf8')) as {
    version: number;
    vaults: {
      branches: { id: string; parentId: string | null; name: string }[];
      entries: {
        title: string;
        branchId: string | null;
        totp: string;
        fields: { name: string }[];
        attachments?: { name: string; data: string }[];
      }[];
    }[];
  };
  expect(out.version).toBe(2);
  const all = out.vaults.flatMap((v) => v.entries.map((e) => ({ v, e })));
  const found = all.find((x) => x.e.title === 'Глубокий сервер')!;
  expect(found.e.totp).toBe('JBSWY3DPEHPK3PXP');
  expect(found.e.fields[0]!.name).toBe('Порт SSH');
  expect(Buffer.from(found.e.attachments![0]!.data, 'base64').toString()).toBe('hello-attachment');
  // пять уровней папок сохранены; над ними — папка с названием исходного сейфа
  const names: string[] = [];
  for (let cur = found.e.branchId; cur;) {
    const b = found.v.branches.find((x) => x.id === cur)!;
    names.unshift(b.name);
    cur = b.parentId;
  }
  expect(names).toEqual(['Серверы', ...deep]);
  expect(all.some((x) => x.e.title === 'Сканер')).toBe(true);

  // экран ноутбука: обе вкладки помещаются без горизонтальной прокрутки, главная кнопка видна без прокрутки страницы
  await page.getByTestId('export-format').selectOption('encrypted');
  for (const [w, h] of [
    [1280, 800],
    [1366, 768],
  ] as const) {
    await page.setViewportSize({ width: w, height: h });
    for (const tabName of ['import', 'export'] as const) {
      await page.getByTestId(`tab-${tabName}`).click();
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);
    }
    const box = (await page.getByTestId('export-run').boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(h);
    if (w === 1366) await page.screenshot({ path: 'docs/screenshots/transfer-export.png' });
  }
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.getByTestId('menu-toggle').click();
  await page.getByTestId('menu-vault').click();
});

test('a second user joins a shared vault; revoking access and rotating the key', async ({
  browser,
}: {
  browser: Browser;
}) => {
  // шифрование и расшифровка файла в 40 МиБ на медленном исполнителе CI занимают минуты
  test.setTimeout(420_000);
  const page = adminPage;
  // администратор открывает регистрацию в настройках
  await page.getByTestId('menu-toggle').click();
  await page.getByTestId('menu-full').click();
  await page.getByTestId('admin-tab-settings').click();
  await page.getByTestId('set-registration').selectOption('open');

  memberPage = await (await browser.newContext()).newPage();
  await register(memberPage, MEMBER);

  // администратор создаёт общее хранилище
  await page.getByTestId('menu-toggle').click();
  await page.getByTestId('menu-vault').click();
  await expect(page.getByTestId('vault-select')).toBeVisible();
  await page.getByTestId('vault-actions').click();
  await page.getByTestId('btn-new-vault').click();
  await page.getByTestId('name-input').fill('Команда');
  await page.getByTestId('name-ok').click();
  await expect(page.getByTestId('vault-select').locator('option:checked')).toHaveText('Команда');
  await addEntry(page, { title: 'Общий сервер', username: 'ops', password: 'Shared-Secret-77!aa' });

  // вложение: шифруется в браузере, на сервере лежит только шифртекст
  await page.getByTestId('tab-files').click();
  await expect(page.getByTestId('files-empty')).toBeVisible();
  await page.getByTestId('file-input').setInputFiles({
    name: 'договор.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from(FILE_TEXT),
  });
  await expect(page.getByTestId('file-row')).toContainText('договор.txt');
  const stored = storedFiles();
  expect(stored.length).toBeGreaterThanOrEqual(1);
  for (const f of stored) {
    const raw = readFileSync(f);
    expect(raw.includes(Buffer.from(FILE_TEXT))).toBe(false);
    expect(raw.includes(Buffer.from('договор'))).toBe(false);
  }
  expect(await downloadText(page)).toBe(FILE_TEXT);
  await bigFileRoundTrip(page);

  // добавление участника
  await page.getByTestId('vault-actions').click();
  await page.getByTestId('btn-vault-settings').click();
  // единое окно «Предоставить доступ»: поиск сотрудника, уровень, одно действие
  await page.getByTestId('grant-open').click();
  await page.getByTestId('grant-search').fill('member');
  await page.getByTestId(`grant-option-${MEMBER.email}`).click();
  await expect(page.getByTestId('grant-chip')).toHaveCount(1);
  await page.getByTestId('grant-level').selectOption('builtin:editor');
  await page.getByTestId('grant-submit').click();
  await expect(page.getByTestId('grant-dialog')).not.toBeVisible();
  await expect(page.getByTestId('member-row').filter({ hasText: MEMBER.email })).toContainText(
    /выдан|issued/,
  );

  // то же окно на уровне записи: участник помечен «уже есть доступ», правило назначается одним действием
  await page.getByTestId('menu-toggle').click();
  await page.getByTestId('menu-vault').click();
  await page.getByTestId('entry-row').filter({ hasText: 'Общий сервер' }).click();
  await page.getByTestId('tab-access').click();
  await page.getByTestId('grant-open').click();
  await expect(page.getByTestId('grant-level').locator('option[value="structure"]')).toHaveCount(0);
  await page.getByTestId('grant-search').fill('member');
  await expect(page.getByTestId(`grant-option-${MEMBER.email}`)).toContainText(
    /уже есть доступ|already has access/,
  );
  await page.getByTestId(`grant-option-${MEMBER.email}`).click();
  await page.getByTestId('grant-submit').click();
  await expect(page.getByTestId('grant-notice')).toBeVisible();
  await expect(page.getByTestId('entry-access-grant').filter({ hasText: MEMBER.name })).toHaveCount(
    1,
  );
  // срок правила меняется на месте и снимается очисткой даты
  const memberRule = page.getByTestId('entry-access-grant').filter({ hasText: MEMBER.name });
  const day = new Date(Date.now() + 5 * 86_400_000);
  const ymd = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
  await memberRule.getByTestId('grant-expiry').fill(ymd);
  await expect(memberRule.getByTestId('grant-expiry')).toHaveValue(ymd);
  await memberRule.getByTestId('grant-expiry').fill('');
  await expect(memberRule.getByTestId('grant-expiry')).toHaveValue('');

  // участник видит хранилище и запись, читает её
  await memberPage.reload();
  await expect(memberPage.getByTestId('vault-select')).toBeVisible({ timeout: 90_000 });
  await memberPage.getByTestId('vault-select').selectOption({ label: 'Команда' });
  await expect(memberPage.getByTestId('entry-row')).toHaveCount(1, { timeout: 30_000 });
  await memberPage.getByTestId('entry-row').click();
  await memberPage.getByTestId('btn-reveal').click();
  await expect(memberPage.getByTestId('view-password')).toHaveText('Shared-Secret-77!aa');
  expect(await downloadText(memberPage)).toBe(FILE_TEXT);

  // отзыв доступа и ротация ключа
  await page.getByTestId('vault-actions').click();
  await page.getByTestId('btn-vault-settings').click();
  await page.getByTestId(`remove-${MEMBER.email}`).click();
  await expect(page.getByTestId('rotation-hint')).toBeVisible();
  // пароль, который участник видел, стоит сменить: событие с причиной «отзыв доступа»
  await expect(page.getByTestId('signal-cause')).toContainText(
    new RegExp(`(после отзыва доступа|after access was revoked from):? ${MEMBER.name}`),
  );
  page.once('dialog', (d) => void d.accept());
  await page.getByTestId('btn-rotate-hint').click();
  await expect(page.getByTestId('settings-notice')).toBeVisible({ timeout: 90_000 });
  await memberPage.reload();
  await expect(memberPage.getByTestId('vault-select')).toBeVisible({ timeout: 90_000 });
  await expect(
    memberPage.getByTestId('vault-select').locator('option', { hasText: 'Команда' }),
  ).toHaveCount(0);

  // данные после ротации открываются администратором
  await page.getByTestId('menu-toggle').click();
  await page.getByTestId('menu-vault').click();
  await expect(page.getByTestId('entry-row').first()).toBeVisible({ timeout: 30_000 });
  await page.getByTestId('entry-row').first().click();
  // после ротации ключа файл открывается новым ключом и содержимое прежнее
  expect(await downloadText(page)).toBe(FILE_TEXT);
  for (const f of storedFiles())
    expect(readFileSync(f).includes(Buffer.from(FILE_TEXT))).toBe(false);
  void login;
});

test('offboarding a member: one «change passwords» summary in the card, the cause on each vault event', async ({
  browser,
}: {
  browser: Browser;
}) => {
  const page = adminPage;
  const LEAVER = {
    email: 'ws.leaver@example.com',
    name: 'Уходящий Сотрудник',
    password: 'ws-leaver-master-password-3',
  };
  const leaverPage = await (await browser.newContext()).newPage();
  await register(leaverPage, LEAVER);
  await leaverPage.context().close();

  // доступ к сейфу «Команда» с записью «Общий сервер»
  await page.getByTestId('menu-toggle').click();
  await page.getByTestId('menu-vault').click();
  await page.getByTestId('vault-select').selectOption({ label: 'Команда' });
  await page.getByTestId('vault-actions').click();
  await page.getByTestId('btn-vault-settings').click();
  await page.getByTestId('grant-open').click();
  await page.getByTestId('grant-search').fill('leaver');
  await page.getByTestId(`grant-option-${LEAVER.email}`).click();
  await page.getByTestId('grant-level').selectOption('builtin:editor');
  await page.getByTestId('grant-submit').click();
  await expect(page.getByTestId('member-row').filter({ hasText: LEAVER.email })).toBeVisible();

  // увольнение и одно общее событие в карточке сотрудника
  await page.getByTestId('menu-toggle').click();
  await page.getByTestId('menu-full').click();
  await page.getByTestId('admin-tab-users').click();
  // карточка: откуда доступ к сейфу и сколько записей видно
  await page.getByTestId(`profile-open-${LEAVER.email}`).click();
  await expect(page.getByTestId('profile-access')).toContainText('Команда');
  await expect(page.getByTestId('profile-access')).toContainText(
    /напрямую: Редактор|directly: Editor/,
  );
  await expect(page.getByTestId('profile-access-sees')).toContainText(/\d+/);
  await page.getByTestId(`user-actions-${LEAVER.email}`).click();
  await page.getByTestId(`offboard-${LEAVER.email}`).click();
  await page.getByTestId('offboarding-confirm').click();
  await expect(page.getByTestId('offboarding').getByRole('status')).toBeVisible();
  await page.getByTestId(`profile-open-${LEAVER.email}`).click();
  await expect(page.getByTestId('profile-rotation')).toContainText(
    /Закрыто 0 из 1 · доступно вам 1|Closed 0 of 1 · available to you 1/,
  );
  // переход к событиям сейфа: у события указано, после чьего увольнения оно открыто
  await page.getByTestId('profile-rotation').getByRole('link', { name: 'Команда' }).click();
  await expect(page.getByTestId('signal-cause')).toContainText(LEAVER.name);
  // в истории события — почему это риск и что сделать; «К записи» открывает её карточку
  // (следующие сценарии продолжают с рабочего места администратора)
  const row = page.getByTestId('signals-list').locator('li').filter({ hasText: LEAVER.name });
  await row.getByRole('button', { name: /История|History/ }).click();
  await expect(row.getByTestId('signal-advice')).toContainText(/потерявший доступ|lost access/);
  // отклонённое событие уходит в архив закрытых — со временем закрытия
  await row.locator('select').selectOption('dismissed');
  await expect(row).toHaveCount(0);
  await page.getByTestId('signals-tab-closed').click();
  const closedRow = page.getByTestId('signals-list').locator('li').filter({ hasText: LEAVER.name });
  await expect(closedRow).toContainText(/закрыто|closed/);
  await closedRow.locator('[data-testid^="signal-open-"]').click();
  await expect(page.getByTestId('view-title')).toHaveText('Общий сервер');
  await expect(page.getByTestId('add-entry')).toBeVisible();
});

/** Второй корпоративный сейф «Цель» (создаётся в сценарии переноса): личные сейфы по умолчанию выключены. */
const targetVault = (sel: Locator, name = 'Цель') =>
  sel
    .locator('option', { hasText: name })
    .getAttribute('value')
    .then((v) => v!);

test('an entry moves to another vault: re-encrypted for the target, the source copy goes to the trash', async ({
  browser,
}) => {
  // самостоятельный сценарий: первая запись создаёт администратора, иначе выполняется вход
  const page = await (await browser.newContext({ locale: 'ru-RU' })).newPage();
  await page.goto('/');
  if (
    await page
      .getByTestId('name')
      .waitFor({ timeout: 4000 })
      .then(
        () => true,
        () => false,
      )
  ) {
    await register(page, ADMIN, SETUP);
  } else {
    await login(page, ADMIN);
  }
  await page.getByTestId('menu-toggle').click();
  await page.getByTestId('menu-vault').click();
  await expect(page.getByTestId('vault-select')).toBeVisible();
  await page.getByTestId('vault-actions').click();
  await page.getByTestId('btn-new-vault').click();
  await page.getByTestId('name-input').fill('Цель');
  await page.getByTestId('name-ok').click();
  await expect(page.getByTestId('vault-select').locator('option:checked')).toHaveText('Цель');
  await page.getByTestId('vault-actions').click();
  await page.getByTestId('btn-new-vault').click();
  await page.getByTestId('name-input').fill('Перенос');
  await page.getByTestId('name-ok').click();
  await expect(page.getByTestId('vault-select').locator('option:checked')).toHaveText('Перенос');
  await addEntry(page, {
    title: 'Переносимая запись',
    username: 'mover',
    password: 'Move-Secret-42!bb',
  });

  await page.getByTestId('entry-row').filter({ hasText: 'Переносимая запись' }).click();
  await page.getByTestId('entry-actions').click();
  await page.getByTestId('entry-move').click();
  await page.getByTestId('move-target').selectOption({ label: 'Цель' });
  await page.getByTestId('btn-move').click();
  await expect(page.getByTestId('entry-row').filter({ hasText: 'Переносимая запись' })).toHaveCount(
    0,
  );

  // исходная копия в корзине сейфа «Перенос»
  await page.getByTestId('scope-trash').click();
  await expect(page.getByTestId('entry-row').filter({ hasText: 'Переносимая запись' })).toHaveCount(
    1,
  );
  await page.getByTestId('scope-all').click();

  // в личном сейфе запись открывается тем же паролем: её перешифровали ключом целевого сейфа
  await page.getByTestId('vault-select').selectOption({ label: 'Цель' });
  await page.getByTestId('entry-row').filter({ hasText: 'Переносимая запись' }).click();
  await page.getByTestId('btn-reveal').click();
  await expect(page.getByTestId('view-password')).toHaveText('Move-Secret-42!bb');
});

test('the generator follows the chosen options; the generated password is saved and opens', async () => {
  const page = adminPage;
  await page.getByTestId('add-entry').click();
  await page.getByTestId('f-title').fill('Генератор-проверка');
  await page.getByTestId('btn-generator').click();
  await page.getByTestId('gen-mode-password').click();
  // без символов и без похожих знаков
  await page.getByLabel(/символы|symbols/).uncheck();
  await page.getByTestId('gen-avoid').check();
  await page.getByTestId('gen-new').click();
  const generated = (await page.getByTestId('generator-preview').textContent())!.trim();
  expect(generated).toMatch(/^[A-Za-z0-9]{20,}$/);
  expect(generated).not.toMatch(/[0O1lI]/);
  await page.getByTestId('gen-use').click();
  await expect(page.getByTestId('generator')).toHaveCount(0);
  await page.getByTestId('f-save').click();
  await expect(page.getByTestId('view-title')).toHaveText('Генератор-проверка');
  await page.getByTestId('btn-reveal').click();
  await expect(page.getByTestId('view-password')).toHaveText(generated);
});

test('the organization generator: its defaults and never-used characters drive «Generate» in the entry form', async () => {
  const page = adminPage;
  const saved = () =>
    page.waitForResponse(
      (r) => r.url().endsWith('/admin/settings') && r.request().method() === 'PUT',
    );
  const set = async (id: string, value: string) => {
    const done = saved();
    await page.getByTestId(id).fill(value);
    await page.getByTestId(id).dispatchEvent('change');
    await done;
  };
  await page.getByTestId('menu-toggle').click();
  await page.getByTestId('menu-full').click();
  await page.getByTestId('admin-tab-settings').click();
  await page.getByTestId('admin-tab-settings-security').click();
  await set('set-gen-length', '24');
  let done = saved();
  await page.getByTestId('set-gen-symbols').uncheck();
  await done;
  await set('set-gen-exclude', 'abcdefABCDEF');
  // последний включённый класс символов выключить нельзя
  for (const c of ['upper', 'digits']) {
    done = saved();
    await page.getByTestId(`set-gen-${c}`).uncheck();
    await done;
  }
  await expect(page.getByTestId('set-gen-lower')).toBeDisabled();

  await page.getByTestId('menu-toggle').click();
  await page.getByTestId('menu-vault').click();
  await page.getByTestId('add-entry').click();
  await page.getByTestId('btn-generate').click();
  const pw = await page.getByTestId('f-password').inputValue();
  expect(pw).toMatch(/^[g-z]{24}$/);
  await page.getByTestId('btn-generator').click();
  await expect(page.getByTestId('gen-excluded')).toContainText('abcdefABCDEF');
  page.once('dialog', (d) => void d.accept());
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('f-title')).toHaveCount(0);

  // настройки организации — обратно, следующие сценарии их не ждут
  await page.getByTestId('menu-toggle').click();
  await page.getByTestId('menu-full').click();
  await page.getByTestId('admin-tab-settings').click();
  await page.getByTestId('admin-tab-settings-security').click();
  for (const c of ['upper', 'digits', 'symbols']) {
    done = saved();
    await page.getByTestId(`set-gen-${c}`).check();
    await done;
  }
  await set('set-gen-exclude', '');
  await set('set-gen-length', '20');
  await page.getByTestId('menu-toggle').click();
  await page.getByTestId('menu-vault').click();
});

test('an entry with an attachment moves to another vault; the file keeps its content', async () => {
  const page = adminPage;
  await page.getByTestId('menu-toggle').click();
  await page.getByTestId('menu-vault').click();
  await expect(page.getByTestId('vault-select')).toBeVisible();
  await page.getByTestId('vault-actions').click();
  await page.getByTestId('btn-new-vault').click();
  await page.getByTestId('name-input').fill('Приёмник файлов');
  await page.getByTestId('name-ok').click();
  await expect(page.getByTestId('vault-select').locator('option:checked')).toHaveText(
    'Приёмник файлов',
  );
  await page.getByTestId('vault-actions').click();
  await page.getByTestId('btn-new-vault').click();
  await page.getByTestId('name-input').fill('Файлы перенос');
  await page.getByTestId('name-ok').click();
  await expect(page.getByTestId('vault-select').locator('option:checked')).toHaveText(
    'Файлы перенос',
  );
  await addEntry(page, {
    title: 'Запись с файлом',
    username: 'files',
    password: 'Files-Move-7!zz',
  });
  await page.getByTestId('tab-files').click();
  await page.getByTestId('file-input').setInputFiles({
    name: 'перенос.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('СОДЕРЖИМОЕ ФАЙЛА ПРИ ПЕРЕНОСЕ 5521'),
  });
  await expect(page.getByTestId('file-row')).toContainText('перенос.txt');

  await page.getByTestId('entry-row').filter({ hasText: 'Запись с файлом' }).click();
  await page.getByTestId('entry-actions').click();
  await page.getByTestId('entry-move').click();
  const targetVaultId = await targetVault(page.getByTestId('move-target'), 'Приёмник файлов');
  await page.getByTestId('move-target').selectOption(targetVaultId);
  // A corrupted target must leave the source intact and remove the incomplete copy.
  const targetContent = `**/vaults/${targetVaultId}/attachments/*/content`;
  await page.route(targetContent, async (route) => {
    const response = await route.fetch();
    const body = await response.body();
    body[0] = body[0]! ^ 1;
    await route.fulfill({ response, body });
  });
  await page.getByTestId('btn-move').click();
  await expect(page.getByTestId('ws-error')).toBeVisible();
  await expect(page.getByTestId('entry-row').filter({ hasText: 'Запись с файлом' })).toHaveCount(1);
  await page.unroute(targetContent);
  await page.getByTestId('btn-move').click();
  await expect(page.getByTestId('entry-row').filter({ hasText: 'Запись с файлом' })).toHaveCount(0);

  // в личном сейфе файл открывается и совпадает побайтно
  await page
    .getByTestId('vault-select')
    .selectOption(await targetVault(page.getByTestId('vault-select'), 'Приёмник файлов'));
  await expect(page.getByTestId('entry-row').filter({ hasText: 'Запись с файлом' })).toHaveCount(1);
  await page.getByTestId('entry-row').filter({ hasText: 'Запись с файлом' }).click();
  await page.getByTestId('tab-files').click();
  await expect(page.getByTestId('file-row')).toContainText('перенос.txt');
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByTestId('file-download').click(),
  ]);
  expect(download.suggestedFilename()).toBe('перенос.txt');
  expect(readFileSync((await download.path())!, 'utf8')).toBe('СОДЕРЖИМОЕ ФАЙЛА ПРИ ПЕРЕНОСЕ 5521');
});

test('«Add field:» under the form: a field of the chosen type in one click, files up to 10 MB attached on save', async () => {
  const page = adminPage;
  await page.getByTestId('menu-toggle').click();
  await page.getByTestId('menu-vault').click();
  await expect(page.getByTestId('vault-select')).toBeVisible();
  await page.getByTestId('vault-actions').click();
  await page.getByTestId('btn-new-vault').click();
  await page.getByTestId('name-input').fill('Поля и файлы');
  await page.getByTestId('name-ok').click();
  await expect(page.getByTestId('vault-select').locator('option:checked')).toHaveText(
    'Поля и файлы',
  );
  await page.getByTestId('add-entry').click();
  await page.getByTestId('f-title').fill('Роутер склада');
  // ряд на виду без раскрытия «Ещё»: поле сразу нужного типа, курсор в его названии
  await expect(page.getByTestId('f-more')).not.toHaveAttribute('open');
  await page.getByTestId('btn-add-field-password').click();
  await expect(page.getByTestId('field-name-0')).toBeFocused();
  await expect(page.getByTestId('field-type-password-0')).toHaveAttribute('aria-checked', 'true');
  await page.getByTestId('field-name-0').fill('PIN');
  await page.getByTestId('field-value-0').fill('4417');
  await page.getByTestId('btn-add-field-multiline').click();
  await page.getByTestId('field-name-1').fill('Схема');
  await page.getByTestId('field-value-1').fill('порт 1 — касса\nпорт 2 — склад');
  // файлы записи вместе — не больше 10 МБ: больший отклоняется сразу, остальные ждут сохранения
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByTestId('btn-add-field-file').click(),
  ]);
  await chooser.setFiles([
    {
      name: 'прошивка.bin',
      mimeType: 'application/octet-stream',
      buffer: Buffer.alloc(11 * 1024 * 1024),
    },
    { name: 'настройки.txt', mimeType: 'text/plain', buffer: Buffer.from(FILE_TEXT) },
  ]);
  await expect(page.getByTestId('form-error')).toContainText('10');
  await expect(page.getByTestId('pending-files')).toContainText('настройки.txt');
  await expect(page.getByTestId('pending-files')).not.toContainText('прошивка.bin');
  await page.getByTestId('f-save').click();
  await expect(page.getByTestId('view-title')).toHaveText('Роутер склада');
  await page.getByTestId('tab-files').click();
  await expect(page.getByTestId('file-row')).toContainText('настройки.txt', { timeout: 30_000 });
  await expect(page.getByTestId('files-usage')).toContainText('10');
  // в уже сохранённой записи предел тот же: файл больше 10 МБ не загружается
  await page.getByTestId('file-input').setInputFiles({
    name: 'прошивка.bin',
    mimeType: 'application/octet-stream',
    buffer: Buffer.alloc(11 * 1024 * 1024),
  });
  await expect(page.getByTestId('files-error')).toContainText('10');
  await expect(page.getByTestId('file-row')).toHaveCount(1);
});

test('a lost phone: the administrator resets the second factor from the user card, the employee signs in and sets it up again', async ({
  browser,
}) => {
  const { totp, parseTotpInput } = await import('../packages/crypto/dist/index.js');
  // сотрудник включает второй фактор
  const member = await (await browser.newContext()).newPage();
  await login(member, MEMBER);
  await member.getByTestId('menu-toggle').click();
  await member.getByTestId('menu-security').click();
  await member.getByTestId('mfa-start').click();
  const secret = (await member.getByTestId('mfa-secret').innerText()).trim();
  await member.getByTestId('mfa-enable-code').fill(await totp(parseTotpInput(secret)));
  await member.getByTestId('mfa-enable').click();
  await member.getByTestId('mfa-codes-saved').click();
  await member.getByTestId('menu-toggle').click();
  await member.getByTestId('signout').click();

  // администратор: в списке видно, у кого второй фактор; сброс — пункт меню строки, подтверждение в карточке
  const page = adminPage;
  await page.getByTestId('menu-toggle').click();
  await page.getByTestId('menu-full').click();
  await page.getByTestId('admin-tab-users').click();
  await expect(page.getByTestId(`user-mfa-${MEMBER.email}`)).toBeVisible();
  await page.getByTestId(`user-actions-${MEMBER.email}`).click();
  await page.getByTestId(`reset-mfa-${MEMBER.email}`).click();
  const confirm = page.getByTestId('mfa-reset-confirm');
  await expect(confirm).toContainText(MEMBER.name);
  await expect(confirm).toContainText(/паролем|password/);
  await confirm.getByTestId('mfa-reset-do').click();
  await expect(page.getByTestId('mfa-reset-done')).toBeVisible();
  await expect(page.getByTestId('profile-mfa')).toContainText(
    /без второго фактора|no second factor/,
  );
  await expect(page.getByTestId('profile-mfa-reset')).toHaveCount(0);
  await expect(page.getByTestId(`user-mfa-${MEMBER.email}`)).toHaveCount(0);
  // без второго фактора пункта сброса в меню нет
  await page.getByTestId(`user-actions-${MEMBER.email}`).click();
  await expect(page.getByTestId(`reset-mfa-${MEMBER.email}`)).toHaveCount(0);
  await page.keyboard.press('Escape');

  // сотрудник входит одним паролем; уведомление ведёт туда, где второй фактор настраивается заново
  await login(member, MEMBER);
  await expect(member.getByTestId('mfa-code')).toHaveCount(0);
  await member.getByTestId('notification-bell').click();
  const note = member
    .getByTestId('notification-row')
    .filter({ hasText: /сбросил второй фактор|reset your second factor/ });
  await note.getByTestId('notification-open').click();
  await expect(member).toHaveURL(/\/security/);
  await expect(member.getByTestId('mfa-start')).toBeVisible();
  await member.context().close();
});

test('a chief administrator connects a 60-second hardware token and the employee signs in with it', async ({
  browser,
}) => {
  const { base32Encode, totp } = await import('../packages/crypto/dist/index.js');
  const secret = base32Encode(Uint8Array.from({ length: 32 }, (_, i) => i + 1));
  const params = { secret, algorithm: 'SHA-256', period: 60 } as const;
  const step = params.period * 1000;
  const member = await (await browser.newContext()).newPage();
  await login(member, MEMBER);

  const page = adminPage;
  await page.getByTestId(`profile-open-${MEMBER.email}`).click();
  await page.getByTestId('profile-mfa-import').click();
  const form = page.getByTestId('profile-mfa-import-form');
  const code = form.getByTestId('profile-mfa-import-code');
  const submit = form.getByTestId('profile-mfa-import-do');
  await form.getByTestId('profile-mfa-import-secret').fill(secret);
  await form.getByTestId('profile-mfa-import-algorithm').selectOption('SHA256');
  await form.getByTestId('profile-mfa-import-period').selectOption('60');
  const password = form.getByTestId('profile-mfa-import-password');
  if (await password.isVisible()) await password.fill(ADMIN.password);

  const now = Date.now();
  const near = await Promise.all([-1, 0, 1, 2].map((n) => totp(params, now + n * step)));
  const wrong = ['000000', '111111', '222222', '333333', '444444'].find((c) => !near.includes(c))!;
  await code.fill(wrong);
  await submit.click();
  await expect(form.getByRole('alert')).toContainText(/Код не подошёл|code did not match/);

  await code.fill(await previousTotpCode(params));
  await submit.click();
  await expect(page.getByTestId('profile-mfa-import-done')).toBeVisible();
  await expect(page.getByTestId(`user-mfa-${MEMBER.email}`)).toBeVisible();

  await member.reload();
  await expect(member).toHaveURL(/\/login$/);
  await member.getByTestId('email').fill(MEMBER.email);
  await member.getByTestId('password').fill(MEMBER.password);
  await member.getByTestId('submit').click();
  await expect(member.getByTestId('mfa-code')).toBeVisible({ timeout: 90_000 });
  await expect(member.getByTestId('vault-select')).toHaveCount(0);
  await member.getByTestId('mfa-code').fill(await totp(params));
  await member.getByTestId('submit').click();
  await expect(member.getByTestId('vault-select')).toBeVisible({ timeout: 90_000 });
  await member.context().close();
});

test('two-factor sign-in: enrol, sign out, password alone is not enough, code completes', async ({
  browser,
}) => {
  const { totp, parseTotpInput } = await import('../packages/crypto/dist/index.js');
  const page = adminPage;
  await page.getByTestId('menu-toggle').click();
  await page.getByTestId('menu-security').click();
  await page.getByTestId('mfa-start').click();
  const secret = (await page.getByTestId('mfa-secret').innerText()).trim();
  await page.getByTestId('mfa-enable-code').fill(await previousTotpCode(parseTotpInput(secret)));
  await page.getByTestId('mfa-enable').click();
  await expect(page.getByTestId('mfa-backup-codes').locator('li')).toHaveCount(10);
  const backup = (
    await page.getByTestId('mfa-backup-codes').locator('li').first().innerText()
  ).trim();
  await page.getByTestId('mfa-codes-saved').click();
  await expect(page.getByTestId('mfa-state')).toContainText(/10/);

  await page.getByTestId('menu-toggle').click();

  await page.getByTestId('signout').click();
  const fresh = await (await browser.newContext()).newPage();
  await fresh.goto('/login');
  await fresh.getByTestId('email').fill(ADMIN.email);
  await fresh.getByTestId('password').fill(ADMIN.password);
  await fresh.getByTestId('submit').click();
  await expect(fresh.getByTestId('mfa-code')).toBeVisible({ timeout: 90_000 });
  // без кода вход не завершается
  await expect(fresh.getByTestId('vault-select')).toHaveCount(0);
  await fresh.getByTestId('mfa-code').fill('000000');
  await fresh.getByTestId('submit').click();
  await expect(fresh.getByTestId('error')).toBeVisible();
  await fresh.getByTestId('mfa-code').fill(await totp(parseTotpInput(secret)));
  await fresh.getByTestId('submit').click();
  await expect(fresh.getByTestId('vault-select')).toBeVisible({ timeout: 90_000 });
  // данные доступны после входа с кодом
  await expect(fresh.getByTestId('entry-row').first()).toBeVisible({ timeout: 30_000 });

  // резервный код работает один раз
  await fresh.getByTestId('menu-toggle').click();
  await fresh.getByTestId('signout').click();
  const login2 = async (code: string) => {
    await fresh.goto('/login');
    await fresh.getByTestId('email').fill(ADMIN.email);
    await fresh.getByTestId('password').fill(ADMIN.password);
    await fresh.getByTestId('submit').click();
    await fresh.getByTestId('mfa-code').fill(code);
    await fresh.getByTestId('submit').click();
  };
  await login2(backup);
  await expect(fresh.getByTestId('vault-select')).toBeVisible({ timeout: 90_000 });
  await fresh.getByTestId('menu-toggle').click();
  await fresh.getByTestId('signout').click();
  await login2(backup);
  await expect(fresh.getByTestId('error')).toBeVisible({ timeout: 90_000 });
});
