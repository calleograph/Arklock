import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { createContext, type AppContext } from '../src/context.js';
import {
  circleMembers,
  circles,
  entries,
  grants,
  mailQueue,
  notificationPreferences,
  roles,
  settings,
  signals,
  userNotifications,
  users,
  vaultCircles,
  vaultMembers,
} from '../src/db/schema.js';
import { deliverQueuedMail, MAIL_MAX_ROWS } from '../src/mail/send.js';
import { runMaintenance } from '../src/maintenance.js';
import { APP_SECRET, createTestApp, TestClient } from './helpers.js';
import { fakeSmtp } from './smtp-fake.js';

const path = '/notifications/preferences';
const legacy = { access: true, security: true, sharing: true, system: true };
const prefs = { ...legacy, security: false, digestEmail: true };
const circleId = crypto.randomUUID();
const privateTitle = 'Synthetic vault title';
let ctx: AppContext;
let fixture: Awaited<ReturnType<typeof createTestApp>>;
let owner: TestClient;
let member: TestClient;
let smtp: Awaited<ReturnType<typeof fakeSmtp>>;

beforeAll(async () => {
  // Очередь в этом наборе запускается вручную, без фонового таймера между проверками.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  fixture = await createTestApp();
  const config = loadConfig({ NODE_ENV: 'test', DATABASE_URL: 'pglite:memory', APP_SECRET });
  ctx = createContext(config, fixture.database);
  owner = new TestClient(fixture.app, 'owner@example.com', 'synthetic-owner-123');
  await owner.register();
  await ctx.db.insert(settings).values({ key: 'registration.mode', value: 'open' });
  member = new TestClient(fixture.app, 'member@example.com', 'synthetic-member-123');
  await member.register();
  await owner.login();
  await member.login();
  smtp = await fakeSmtp({ rcpt: (n) => (n === 1 ? '450 Try again' : null) });
});
afterAll(async () => {
  await fixture.app.close();
  await smtp.close();
  vi.useRealTimers();
});

it('email is opt-in, independent from the inbox, and preserved by older clients', async () => {
  expect((await member.req('GET', path)).json()).toEqual({ ...legacy, digestEmail: false });
  expect((await member.req('PUT', path, { ...legacy, digestEmail: 1 })).statusCode).toBe(400);
  expect((await member.req('PUT', path, prefs)).json()).toEqual(prefs);
  await member.req('PUT', path, { ...legacy, security: false });
  expect((await member.req('GET', path)).json()).toEqual(prefs);
  expect((await owner.req('GET', path)).json().digestEmail).toBe(false);
});

const queued = () => ctx.db.select().from(mailQueue).where(eq(mailQueue.status, 'queued'));
const inbox = () =>
  ctx.db.select().from(userNotifications).where(eq(userNotifications.event, 'signals.digest'));
const week = (n: number) =>
  runMaintenance(ctx.db, new Date(Date.now() + n * 7 * 86_400_000), undefined, ctx);

it('queues one aggregate across group and custom roles, excludes denials and trash, retries a failed week atomically', async () => {
  const { db } = ctx;
  await db.insert(circles).values({ id: circleId, name: 'Digest administrators' });
  await db.insert(circleMembers).values({ circleId, userId: member.userId });
  const first = await owner.createSharedVault(privateTitle);
  const second = await owner.createSharedVault('Secondary vault');
  await db.insert(vaultCircles).values({ circleId, vaultId: first.id, role: 'admin' });
  const customRoleId = crypto.randomUUID();
  await db.insert(roles).values({
    id: customRoleId,
    scope: 'vault',
    name: 'Digest role',
    allow: ['members.manage', 'entry.read'],
  });
  await db
    .insert(vaultMembers)
    .values({ vaultId: second.id, userId: member.userId, role: 'limited', customRoleId });
  const add = async (vault: typeof first, type: 'weak' | 'compromised') => {
    const { entryId } = await owner.createEntry(
      { password: 'synthetic-password' },
      { vaultId: vault.id, vaultKey: vault.key },
    );
    await db.insert(signals).values({
      id: crypto.randomUUID(),
      vaultId: vault.id,
      entryId,
      type,
      reportedBy: owner.userId,
    });
    return entryId;
  };
  await add(first, 'weak');
  await add(second, 'compromised');
  const hidden = await add(first, 'compromised');
  const deleted = await add(first, 'weak');
  await db.insert(grants).values({
    id: crypto.randomUUID(),
    vaultId: first.id,
    targetType: 'entry',
    targetId: hidden,
    role: 'none',
    subjectType: 'user',
    subjectId: member.userId,
    createdBy: owner.userId,
  });
  await db.update(entries).set({ deletedAt: new Date() }).where(eq(entries.id, deleted));
  // SMTP отсутствует, персональная подписка не мешает доставке другим в приложение.
  expect((await week(0)).digest).toBe(2);
  expect(await queued()).toEqual([]);
  expect((await inbox()).every((n) => n.userId === owner.userId)).toBe(true);
  await owner.reqStep('PUT', '/admin/smtp', {
    host: '127.0.0.1',
    port: smtp.port,
    security: 'none',
    from: 'sender@example.com',
    confirmInsecure: true,
  });
  await db.execute(
    sql`alter table mail_queue add constraint digest_failure check(false) not valid`,
  );
  await expect(week(1)).rejects.toThrow();
  expect(await inbox()).toHaveLength(2);
  await db.execute(sql`alter table mail_queue drop constraint digest_failure`);
  const runs = await Promise.all([week(1), week(1)]);
  expect(runs.map((r) => r.digest).sort()).toEqual([0, 2]);
  expect(await inbox()).toHaveLength(4);
  const rows = await queued();
  expect(rows).toHaveLength(1);
  expect(rows[0]?.to).toBe(member.email);
  expect(rows[0]?.payloadCipher).not.toContain(member.userId);
  await deliverQueuedMail(ctx);
  expect((await queued())[0]?.lastCode).toBe('temporary');
  await deliverQueuedMail(ctx, new Date(Date.now() + 90_000));
  expect(smtp.received).toHaveLength(1);
  const raw = smtp.received[0]!.data.split('\r\n\r\n')[1]!;
  const text = Buffer.from(raw, 'base64').toString('utf8');
  expect(text).toContain('Open security events — 2. High risk — 1.');
  for (const value of [
    privateTitle,
    first.id,
    second.id,
    hidden,
    member.userId,
    'synthetic-password',
    'http',
  ])
    expect(text).not.toContain(value);
  expect((await db.select().from(mailQueue))[0]?.payloadCipher).toBe('');
});

it('honours the organisation mail policy and rechecks subscription, email and effective rights at dispatch', async () => {
  const { db } = ctx;
  const key = 'notifications.security';
  await db
    .insert(settings)
    .values({ key, value: false })
    .onConflictDoUpdate({ target: settings.key, set: { value: false } });
  await week(2);
  expect(await queued()).toHaveLength(0);
  await db.update(settings).set({ value: true }).where(eq(settings.key, key));
  await week(3);
  expect(await queued()).toHaveLength(1);
  await member.req('PUT', path, { ...prefs, digestEmail: false });
  await deliverQueuedMail(ctx);
  await member.req('PUT', path, prefs);
  await week(4);
  expect(await queued()).toHaveLength(1);
  await db.update(users).set({ email: 'changed@example.com' }).where(eq(users.id, member.userId));
  await deliverQueuedMail(ctx);
  await week(5);
  expect(await queued()).toHaveLength(1);
  await db.delete(circleMembers).where(eq(circleMembers.circleId, circleId));
  await db
    .update(vaultMembers)
    .set({ expiresAt: new Date() })
    .where(eq(vaultMembers.userId, member.userId));
  await deliverQueuedMail(ctx);
  await week(6);
  expect(await queued()).toHaveLength(0);
  expect(smtp.received).toHaveLength(1);
  expect(
    (await db.select().from(mailQueue)).filter(
      (row) => row.lastCode === 'disabled' && !row.payloadCipher,
    ),
  ).toHaveLength(3);
});

it('keeps inbox alerts and resumes without duplicate email after running out of queue slots', async () => {
  const { db } = ctx;
  await db.insert(notificationPreferences).values({ userId: owner.userId, digestEmail: true });
  await db.insert(circleMembers).values({ circleId, userId: member.userId });
  await db.delete(mailQueue);
  await db.execute(sql`
    insert into mail_queue (id, profile_id, recipient, type, payload_cipher, expires_at)
    select gen_random_uuid(), 'default', 'filler@example.com', 'test', '', now() + interval '1 day'
    from generate_series(1, ${MAIL_MAX_ROWS - 1}::int)
  `);
  const emails = () =>
    db.select({ to: mailQueue.to }).from(mailQueue).where(eq(mailQueue.type, 'security'));
  const before = (await inbox()).length;
  expect((await week(7)).digest).toBe(2);
  expect(await emails()).toHaveLength(1);
  expect((await week(7)).digest).toBe(0);
  expect((await week(8)).digest).toBe(2);
  await db
    .update(mailQueue)
    .set({ status: 'cancelled', createdAt: new Date(0) })
    .where(eq(mailQueue.type, 'test'));
  expect((await week(8)).digest).toBe(0);
  expect((await week(8)).digest).toBe(0);
  expect((await emails()).map((r) => r.to).sort()).toEqual(['changed@example.com', owner.email]);
  expect(await inbox()).toHaveLength(before + 4);
  await deliverQueuedMail(ctx);
  expect(await db.$count(mailQueue)).toBe(2);
});
