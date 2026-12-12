import { grantAllPendingKeys, logGrantFailure } from './managed-keys.js';
import { eq, lt, or, and, isNotNull, sql } from 'drizzle-orm';
import { MAX_EVENTS } from './shield/events.js';
import type { BlobStore } from './blobs.js';
import type { Db } from './db/connect.js';
import { audit } from './audit.js';
import { expireAccounts } from './account-expiry.js';
import { rotateExpiredAccess } from './rotate-signals.js';
import type { AppContext } from './context.js';
import { enqueueMail } from './mail/send.js';
import { SmtpError } from './mail/smtp.js';
import { signalDigests } from './signal-digests.js';
import {
  captchaUsed,
  handoffs,
  ledger,
  securityBlocks,
  securityEvents,
  sessions,
  settings,
} from './db/schema.js';
import { sweepHandoffs } from './handoff-store.js';
import { notifyUsers } from './notifications.js';
import { sweepBlobs } from './routes/attachments.js';
import { purgeExpiredTrash } from './routes/content.js';

/** Плановое обслуживание. Возвращает число удалённых объектов по категориям (для журнала и тестов). */
export async function runMaintenance(
  db: Db,
  now = new Date(),
  blobs?: BlobStore,
  /** В процессе сервера доступны ключ установки для простого входа и очередь писем. */
  ctx?: AppContext,
) {
  const expired = (await expireAccounts(db, now)).length;
  if (ctx)
    await grantAllPendingKeys({ db, appSecret: ctx.config.APP_SECRET }).catch(logGrantFailure);
  const [ret] = await db.select().from(settings).where(eq(settings.key, 'trash.retentionDays'));
  const days = typeof ret?.value === 'number' ? ret.value : 30;
  const trash = await purgeExpiredTrash(db, days, now, blobs);
  const old = new Date(now.getTime() - 30 * 86_400_000);
  const sess = await db
    .delete(sessions)
    .where(
      or(
        lt(sessions.expiresAt, old),
        and(isNotNull(sessions.revokedAt), lt(sessions.revokedAt, old)),
      ),
    )
    .returning({ id: sessions.id });
  const hand = await db
    .delete(handoffs)
    .where(lt(handoffs.expiresAt, old))
    .returning({ id: handoffs.id });
  // истёкшие, отозванные, исчерпанные передачи: шифртекст и ключ сервера уничтожаются (обычно это уже сделал
  // ежеминутный проход — здесь страховка на случай, если процесс долго не работал)
  await sweepHandoffs(db, now);
  const shieldRetention = await pruneSecurityData(db, now);
  const files = blobs ? await sweepBlobs({ db, blobs }, now) : { orphans: 0, pending: 0 };
  return {
    trash,
    sessions: sess.length,
    handoffs: hand.length,
    files,
    journal: await pruneLedger(db, now),
    securityEvents: shieldRetention,
    expired,
    lapsed: await rotateExpiredAccess(db, now),
    digest: await db.transaction((tx) => signalsDigest(tx, now, ctx)),
  };
}

const PRUNE_BATCH = 10_000;

/** Журнал событий безопасности: срок хранения и верхний предел строк; старые блокировки и использованные решения проверки. */
async function pruneSecurityData(db: Db, now: Date): Promise<number> {
  const [row] = await db.select().from(settings).where(eq(settings.key, 'security.shield'));
  const raw = (row?.value as { retentionDays?: number } | undefined)?.retentionDays;
  const days = typeof raw === 'number' && raw >= 7 ? raw : 90;
  const old = await db
    .delete(securityEvents)
    .where(lt(securityEvents.at, new Date(now.getTime() - days * 86_400_000)))
    .returning({ id: securityEvents.id });
  await db.execute(
    sql`delete from security_events where id < (select id from security_events order by id desc offset ${MAX_EVENTS} limit 1)`,
  );
  await db
    .delete(securityBlocks)
    .where(lt(securityBlocks.expiresAt, new Date(now.getTime() - 180 * 86_400_000)));
  await db.delete(captchaUsed).where(lt(captchaUsed.expiresAt, now));
  return old.length;
}

/**
 * Срок хранения журнала действий (`ledger.retentionDays`, 0 — бессрочно, иначе не меньше 30 дней).
 * Старые события удаляются пачками (без долгой блокировки таблицы), удаление само записывается в журнал —
 * и уходит в syslog и вебхуки, как любое событие: пробел в журнале объясним.
 */
async function pruneLedger(db: Db, now: Date): Promise<number> {
  const [row] = await db.select().from(settings).where(eq(settings.key, 'ledger.retentionDays'));
  const days = typeof row?.value === 'number' && row.value >= 30 ? row.value : 0;
  if (!days) return 0;
  const cutoff = new Date(now.getTime() - days * 86_400_000);
  let count = 0;
  for (;;) {
    const gone = await db
      .delete(ledger)
      .where(
        sql`${ledger.id} in (select ${ledger.id} from ${ledger} where ${ledger.at} < ${cutoff} limit ${PRUNE_BATCH})`,
      )
      .returning({ id: ledger.id });
    count += gone.length;
    if (gone.length < PRUNE_BATCH) break;
  }
  if (count)
    await audit(db, 'system:maintenance', 'ledger.pruned', null, {
      before: cutoff.toISOString(),
      count,
      days,
    });
  return count;
}

const DIGEST_EVERY_MS = 7 * 86_400_000;

// Уведомления, очередь и отметка недели фиксируются вместе. После сбоя проход можно повторить.
async function signalsDigest(db: Db, now: Date, ctx?: AppContext): Promise<number> {
  await db.execute(sql`select pg_advisory_xact_lock(hashtext('arklock.signals.digest'))`);
  const key = 'signals.digestAt';
  const pending = 'signals.digestMailFrom';
  const [row] = await db.select().from(settings).where(eq(settings.key, key));
  const last = typeof row?.value === 'string' ? Date.parse(row.value) : 0;
  const [resume] = await db.select().from(settings).where(eq(settings.key, pending));
  const from = typeof resume?.value === 'string' ? resume.value : '';
  const due = !Number.isFinite(last) || now.getTime() - last >= DIGEST_EVERY_MS;
  if (!from && !due) return 0;
  let sent = 0;
  const recipients = new Map<string, string>();
  for (const digest of await signalDigests(db, now)) {
    if (digest.byMail && digest.userId >= from) recipients.set(digest.userId, digest.email);
    if (!due || digest.inbox === false) continue;
    const ok = await notifyUsers(db, [digest.userId], {
      category: 'security',
      event: 'signals.digest',
      vaultId: digest.vaultId,
      resourceType: 'signals',
      resourceId: null,
      detail: { open: String(digest.open), high: String(digest.high) },
    });
    if (!ok) throw new Error('Could not persist weekly digest');
    sent++;
  }
  if (due) {
    const value = now.toISOString();
    await db
      .insert(settings)
      .values({ key, value })
      .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: now } });
  }
  if (ctx) {
    // Уведомления уже сформированы. Даже при числе подписчиков больше размера очереди письма
    // продолжаются со следующего адресата, без повторной рассылки первой части.
    if (from) await db.delete(settings).where(eq(settings.key, pending));
    for (const digestFor of [...recipients.keys()].sort()) {
      try {
        await enqueueMail(
          { ...ctx, db },
          recipients.get(digestFor)!,
          'Arklock — еженедельная сводка / Weekly summary',
          { digestFor },
        );
      } catch (e) {
        if (!(e instanceof SmtpError) || e.code !== 'limit') throw e;
        await db.insert(settings).values({ key: pending, value: digestFor });
        break;
      }
    }
  }
  return sent;
}
