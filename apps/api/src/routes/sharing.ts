import { and, asc, desc, eq, gt, inArray, isNull, lt, ne, sql } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import {
  handoffClaim,
  handoffCreate,
  handoffMail,
  signalPatch,
  signalsPost,
  uuid,
} from '@arklock/contracts';
import { requireVault } from '../access.js';
import { audit, auditedTransaction } from '../audit.js';
import { lockVaultForWrite } from '../vault-mutation.js';
import { enforceDenyRules } from '../automation.js';
import { authOf, requireAuth } from '../auth/session.js';
import type { AppContext } from '../context.js';
import {
  entries,
  handoffClaims,
  handoffKeys,
  handoffs,
  ledger,
  settings,
  signals,
  users,
  vaults,
} from '../db/schema.js';
import {
  CLAIM_MS,
  burn,
  claimHash,
  liveClaim,
  seal,
  sweepHandoffs,
  unseal,
} from '../handoff-store.js';
import { AppError, forbidden, notFound, parse } from '../errors.js';
import { AttemptLimiter } from '../rateLimit.js';
import { sendMail } from '../mail/send.js';
import { publicUrlOf } from '../public-url.js';

/**
 * Передача секретов по ссылке (Handoff): сервер хранит только шифртекст. Ключ ссылки находится во фрагменте URL
 * и серверу неизвестен. Просмотр — отдельный POST (не GET), чтобы предпросмотр ссылок мессенджерами не расходовал просмотры.
 */
export const registerSharingRoutes: FastifyPluginAsync<{ ctx: AppContext }> = async (
  app,
  { ctx },
) => {
  const { db, config } = ctx;
  const openLimiter = new AttemptLimiter(60, 15 * 60_000);
  // письма уходят на любые адреса: предел не даёт превратить сервис в рассылку
  const mailLimiter = new AttemptLimiter(20, 60 * 60_000);
  const auth = requireAuth(ctx);
  const idParam = z.object({ id: uuid });

  // ---- публичная часть (без входа)

  /** Окно после первого открытия закрылось: ссылка больше не действует, даже если просмотры остались. */
  const windowClosed = (h: typeof handoffs.$inferSelect, now = Date.now()) =>
    !!h.openWindowMinutes &&
    !!h.firstOpenedAt &&
    h.firstOpenedAt.getTime() + h.openWindowMinutes * 60_000 <= now;
  const setting = async <T>(key: string, fallback: T): Promise<T> =>
    ((await db.select().from(settings).where(eq(settings.key, key)))[0]?.value as T) ?? fallback;

  const contentAvailable = (h: typeof handoffs.$inferSelect) => {
    const now = Date.now();
    return (
      !h.revokedAt && h.expiresAt.getTime() > now && !windowClosed(h, now) && h.ciphertext !== ''
    );
  };
  const openable = (h: typeof handoffs.$inferSelect) => h.views < h.maxViews && contentAvailable(h);
  const unavailable = () => new AppError(404, 'handoff_unavailable', 'The link is not available');

  app.get('/handoffs/:id/meta', async (req) => {
    const { id } = parse(idParam, req.params);
    const [h] = await db.select().from(handoffs).where(eq(handoffs.id, id));
    // Одинаковый ответ для несуществующих, истёкших и отозванных ссылок: ничего лишнего не раскрываем.
    if (!h || !openable(h)) throw unavailable();
    return {
      hasPassphrase: h.hasPassphrase,
      label: '',
      remainingViews: h.maxViews - h.views,
      expiresAt: h.expiresAt.toISOString(),
      openWindowMinutes: h.openWindowMinutes,
      notice: await setting('links.notice', ''),
    };
  });

  /**
   * Получение. Открытие засчитывается атомарно (два одновременных запроса не превысят лимит). С квитком тот же браузер
   * может повторить запрос в течение CLAIM_MS, не расходуя открытие: ответ мог не дойти (обрыв связи, обновление).
   * Просмотр — POST по нажатию кнопки: почтовые сканеры и предпросмотр ссылок его не вызывают.
   */
  app.post('/handoffs/:id/open', async (req) => {
    const { id } = parse(idParam, req.params);
    const { claim } = parse(handoffClaim, req.body ?? {});
    const ip = req.ip ?? 'unknown';
    if (openLimiter.retryAfter(ip) > 0) {
      throw new AppError(429, 'too_many_attempts', 'Too many attempts, try again later');
    }
    if (claim && (await liveClaim(db, id, claim))) {
      const [h] = await db.select().from(handoffs).where(eq(handoffs.id, id));
      if (!h || !contentAvailable(h)) throw unavailable();
      const ciphertext = await unseal(db, h);
      if (!ciphertext) throw unavailable();
      return {
        ciphertext,
        hasPassphrase: h.hasPassphrase,
        remainingViews: Math.max(0, h.maxViews - h.views),
        resumed: true,
      };
    }
    // окно после первого открытия проверяется в том же условном обновлении, что и число просмотров
    const rows = await db
      .update(handoffs)
      .set({
        views: sql`${handoffs.views} + 1`,
        firstOpenedAt: sql`coalesce(${handoffs.firstOpenedAt}, now())`,
      })
      .where(
        and(
          eq(handoffs.id, id),
          isNull(handoffs.revokedAt),
          gt(handoffs.expiresAt, new Date()),
          lt(handoffs.views, handoffs.maxViews),
          ne(handoffs.ciphertext, ''),
          sql`(${handoffs.openWindowMinutes} is null or ${handoffs.firstOpenedAt} is null or ${handoffs.firstOpenedAt} + ${handoffs.openWindowMinutes} * interval '1 minute' > now())`,
        ),
      )
      .returning();
    const h = rows[0];
    if (!h) {
      openLimiter.fail(ip);
      throw unavailable();
    }
    const ciphertext = await unseal(db, h);
    const remaining = h.maxViews - h.views;
    if (claim && ciphertext)
      await db
        .insert(handoffClaims)
        .values({
          handoffId: id,
          tokenHash: claimHash(claim),
          until: new Date(Date.now() + CLAIM_MS),
        })
        .onConflictDoNothing();
    // последнее открытие без квитка — содержимое уничтожается сразу; с квитком — после подтверждения или через CLAIM_MS
    // ключа сервера нет (база восстановлена из копии) — открыть нельзя, остаток уничтожается
    if (!ciphertext) await burn(db, [id]);
    else if (remaining <= 0) await sweepHandoffs(db);
    await audit(db, 'anonymous', 'handoff.open', `handoff:${id}`, { remaining });
    if (!ciphertext) throw unavailable();
    return { ciphertext, hasPassphrase: h.hasPassphrase, remainingViews: remaining };
  });

  /** Получатель расшифровал содержимое: квиток больше не нужен, после последнего открытия всё уничтожается сразу. */
  app.post('/handoffs/:id/ack', async (req, reply) => {
    const { id } = parse(idParam, req.params);
    const { claim } = parse(handoffClaim, req.body ?? {});
    if (claim)
      await db
        .delete(handoffClaims)
        .where(and(eq(handoffClaims.handoffId, id), eq(handoffClaims.tokenHash, claimHash(claim))));
    await sweepHandoffs(db);
    return reply.status(204).send();
  });

  // ---- управление ссылками

  app.post('/handoffs', { preHandler: auth }, async (req, reply) => {
    const { user } = authOf(req);
    const body = parse(handoffCreate, req.body);
    const [dupe] = await db
      .select({ id: handoffs.id })
      .from(handoffs)
      .where(eq(handoffs.id, body.id));
    if (dupe) throw new AppError(409, 'already_exists', 'Link already exists');
    await enforceDenyRules(db, 'link.create', {
      actor: `user:${user.id}`,
      vaultId: null,
      target: `handoff:${body.id}`,
    });
    // ограничения организации проверяет сервер: клиент мог бы прислать любой срок
    const maxMinutes = await setting('links.maxMinutes', 0);
    const maxViews = await setting('links.maxViews', 100);
    if ((maxMinutes > 0 && body.expiresInMinutes > maxMinutes) || body.maxViews > maxViews) {
      throw new AppError(400, 'link_limit', 'The link exceeds the organization limits', {
        maxMinutes,
        maxViews,
      });
    }
    const { sealed, key } = seal(body.id, body.ciphertext);
    await db.transaction(async (tx) => {
      await tx.insert(handoffs).values({
        id: body.id,
        createdBy: user.id,
        label: body.label,
        ciphertext: sealed,
        wrapped: true,
        kind: body.kind,
        hasPassphrase: body.hasPassphrase,
        expiresAt: new Date(Date.now() + body.expiresInMinutes * 60_000),
        maxViews: body.maxViews,
        openWindowMinutes: body.openWindowMinutes ?? null,
      });
      await tx.insert(handoffKeys).values({ handoffId: body.id, key });
    });
    await audit(db, `user:${user.id}`, 'handoff.create', `handoff:${body.id}`, {
      maxViews: body.maxViews,
      minutes: body.expiresInMinutes,
      kind: body.kind,
    });
    return reply.status(201).send({ id: body.id });
  });

  app.get('/handoffs', { preHandler: auth }, async (req) => {
    const { user } = authOf(req);
    const rows = await db
      .select()
      .from(handoffs)
      .where(eq(handoffs.createdBy, user.id))
      .orderBy(desc(handoffs.createdAt))
      .limit(200);
    const now = Date.now();
    return rows.map((h) => ({
      id: h.id,
      label: h.label,
      kind: h.kind,
      hasPassphrase: h.hasPassphrase,
      createdAt: h.createdAt.toISOString(),
      expiresAt: h.expiresAt.toISOString(),
      maxViews: h.maxViews,
      views: h.views,
      openWindowMinutes: h.openWindowMinutes,
      firstOpenedAt: h.firstOpenedAt?.toISOString() ?? null,
      // содержимое уже уничтожено (после последнего открытия, отзыва или срока)
      destroyed: h.ciphertext === '',
      mailedTo: h.mailedTo,
      status: h.revokedAt
        ? 'revoked'
        : h.views >= h.maxViews
          ? 'used'
          : h.expiresAt.getTime() <= now || windowClosed(h, now) || h.ciphertext === ''
            ? 'expired'
            : 'active',
    }));
  });

  /**
   * Письмо получателю от самого сервиса. Ключ ссылки приходит только чтобы собрать письмо: он не сохраняется и не
   * пишется в журнал; тело письма в очереди зашифровано, стирается после отправки и не уходит после срока ссылки.
   */
  app.post('/handoffs/:id/mail', { preHandler: auth }, async (req) => {
    const { user } = authOf(req);
    const { id } = parse(idParam, req.params);
    const body = parse(handoffMail, req.body);
    if (mailLimiter.retryAfter(user.id) > 0)
      throw new AppError(429, 'too_many_attempts', 'Too many messages, try again later');
    const [h] = await db
      .select()
      .from(handoffs)
      .where(and(eq(handoffs.id, id), eq(handoffs.createdBy, user.id)));
    if (!h || !openable(h)) throw unavailable();
    const base = publicUrlOf(ctx)?.replace(/\/$/, '');
    if (!base) throw new AppError(409, 'mail_unavailable', 'The public address is not set');
    mailLimiter.fail(user.id);
    const link = `${base}/h/${id}#${body.key}`;
    const left = Math.max(1, Math.round((h.expiresAt.getTime() - Date.now()) / 60_000));
    const [ru, en] =
      left < 120
        ? [`${left} мин.`, `${left} min`]
        : left < 2880
          ? [`${Math.round(left / 60)} ч`, `${Math.round(left / 60)} h`]
          : [`${Math.round(left / 1440)} сут.`, `${Math.round(left / 1440)} days`];
    const n = h.maxViews - h.views;
    const name = user.displayName.replace(/[\r\n\0]/g, ' ').slice(0, 100);
    const text = [
      `${name} передаёт вам пароль или данные для входа через Arklock.`,
      `Ссылка действует ${ru}, открыть её можно ${n} раз(а):`,
      link,
      ...(h.hasPassphrase ? ['Для открытия нужен код — его сообщат отдельно.'] : []),
      'После открытия содержимое уничтожается. Не пересылайте это письмо.',
      '',
      `${name} is sharing a password or sign-in details with you via Arklock.`,
      `The link works for ${en} and can be opened ${n} time(s):`,
      link,
      ...(h.hasPassphrase ? ['You need a code to open it; it will be sent separately.'] : []),
      'The content is destroyed once opened. Do not forward this message.',
      '',
    ].join('\n');
    const sent = await sendMail(
      ctx,
      body.to,
      `Arklock: ${name} передаёт вам секрет / shares a secret with you`,
      text,
      'security',
      'handoff',
      h.expiresAt,
    );
    if (sent) await db.update(handoffs).set({ mailedTo: body.to }).where(eq(handoffs.id, id));
    await audit(db, `user:${user.id}`, 'handoff.mail', `handoff:${id}`, { to: body.to, sent });
    return { sent };
  });

  app.delete('/handoffs/:id', { preHandler: auth }, async (req, reply) => {
    const { user } = authOf(req);
    const { id } = parse(idParam, req.params);
    const res = await db
      .update(handoffs)
      .set({ revokedAt: sql`coalesce(${handoffs.revokedAt}, now())` })
      .where(and(eq(handoffs.id, id), eq(handoffs.createdBy, user.id)))
      .returning({ id: handoffs.id });
    if (!res.length) throw notFound();
    await burn(db, [id]);
    await audit(db, `user:${user.id}`, 'handoff.revoke', `handoff:${id}`);
    return reply.status(204).send();
  });

  // ---- события безопасности (сигналы)

  /** Клиент передаёт результат локального анализа паролей: на сервер попадают только идентификаторы записей и типы проблем. */
  app.post('/vaults/:vaultId/signals', { preHandler: auth }, async (req) => {
    const { user } = authOf(req);
    const { vaultId } = parse(z.object({ vaultId: uuid }), req.params);
    const body = parse(signalsPost, req.body);
    return auditedTransaction(db, async (tx) => {
      await lockVaultForWrite(tx, vaultId);
      const access = await requireVault(tx, vaultId, user.id);
      if (!access.isMember || !access.allows('vault.signals')) throw forbidden();
      const live = await tx
        .select({ id: entries.id, branchId: entries.branchId, version: entries.version })
        .from(entries)
        .where(and(eq(entries.vaultId, vaultId), isNull(entries.deletedAt)));
      const allowed = live.filter((e) => access.entry(e.id, e.branchId));
      const { versions } = body;
      if (
        versions &&
        (Object.keys(versions).length !== allowed.length ||
          allowed.some((e) => versions[e.id] !== e.version))
      )
        throw new AppError(409, 'stale_report', 'Reload the vault before reporting');

      const ids = new Set(allowed.map((e) => e.id));
      const items = body.items.filter((i) => ids.has(i.entryId));
      const now = new Date();
      const actor = `user:${user.id}`;
      const created = items.length
        ? await tx
            .insert(signals)
            .values(
              items.map(({ entryId, type }) => ({
                id: crypto.randomUUID(),
                vaultId,
                entryId,
                type,
                reportedBy: user.id,
              })),
            )
            .onConflictDoNothing()
            .returning({ id: signals.id })
        : [];
      for (const r of created)
        await audit(tx, actor, 'signal.create', `signal:${r.id}`, { vault: vaultId });

      // Повтор может быть в недоступной записи. Снять такой сигнал можно лишь после полной проверки.
      const complete = ids.size === live.length;
      const checked = new Set<string>(body.checkedTypes);
      if (!complete) checked.delete('reused');
      const keep = new Set(items.map((i) => `${i.entryId}:${i.type}`));
      const existing = await tx
        .select({
          id: signals.id,
          entryId: signals.entryId,
          type: signals.type,
          status: signals.status,
        })
        .from(signals)
        .where(
          and(
            eq(signals.vaultId, vaultId),
            ne(signals.type, 'rotate'),
            ne(signals.status, 'dismissed'),
          ),
        );
      const reopen: string[] = [];
      const gone: string[] = [];
      for (const s of existing) {
        if (!ids.has(s.entryId)) continue;
        if (keep.has(`${s.entryId}:${s.type}`)) {
          if (s.status === 'resolved') reopen.push(s.id);
        } else if (checked.has(s.type) && s.status !== 'resolved') gone.push(s.id);
      }
      if (reopen.length) {
        const reopened = await tx
          .update(signals)
          .set({ status: 'open', assignedTo: null, updatedAt: now })
          .where(and(inArray(signals.id, reopen), eq(signals.status, 'resolved')))
          .returning({ id: signals.id });
        for (const r of reopened)
          await audit(tx, actor, 'signal.reopen', `signal:${r.id}`, { vault: vaultId });
      }
      const resolved = gone.length
        ? await tx
            .update(signals)
            .set({ status: 'resolved', updatedAt: now })
            .where(and(inArray(signals.id, gone), inArray(signals.status, ['open', 'in_progress'])))
            .returning({ id: signals.id })
        : [];
      for (const r of resolved)
        await audit(tx, actor, 'signal.resolve', `signal:${r.id}`, { vault: vaultId, auto: true });
      if (complete && checked.size)
        await tx.update(vaults).set({ signalsReportedAt: now }).where(eq(vaults.id, vaultId));
      return { created: created.length, resolved: resolved.length };
    });
  });

  app.get('/vaults/:vaultId/signals', { preHandler: auth }, async (req) => {
    const { user } = authOf(req);
    const { vaultId } = parse(z.object({ vaultId: uuid }), req.params);
    const access = await requireVault(db, vaultId, user.id);
    if (!access.isAdmin) throw forbidden();
    const { offset } = parse(
      z.object({ offset: z.coerce.number().int().min(0).max(1_000_000).default(0) }),
      req.query,
    );
    const objects = await db
      .select({ id: entries.id, branchId: entries.branchId })
      .from(entries)
      .where(and(eq(entries.vaultId, vaultId), isNull(entries.deletedAt)));
    const allowed = objects.filter((e) => access.entry(e.id, e.branchId)).map((e) => e.id);
    // Права проверяются до ограничения выдачи, иначе первая тысяча скрытых событий вытеснит доступные.
    const visible = await db
      .select()
      .from(signals)
      .where(and(eq(signals.vaultId, vaultId), inArray(signals.entryId, allowed)))
      .orderBy(
        sql`case when ${signals.status} in ('open', 'in_progress') then 0 else 1 end`,
        desc(signals.updatedAt),
        desc(signals.id),
      )
      .limit(1000)
      .offset(offset);
    const assignees = visible
      .flatMap((r) => [r.assignedTo, r.causeUserId])
      .filter((x): x is string => !!x);
    const us = assignees.length
      ? await db
          .select({ id: users.id, name: users.displayName })
          .from(users)
          .where(inArray(users.id, assignees))
      : [];
    const names = new Map(us.map((u) => [u.id, u.name]));
    return visible.map((s) => ({
      id: s.id,
      entryId: s.entryId,
      type: s.type,
      status: s.status,
      assignedTo: s.assignedTo,
      assignedName: s.assignedTo ? (names.get(s.assignedTo) ?? null) : null,
      // для «смените пароль» — после чьего увольнения
      cause: s.causeUserId
        ? {
            id: s.causeUserId,
            name: names.get(s.causeUserId) ?? null,
            reason: s.causeReason ?? 'offboarding',
          }
        : null,
      createdAt: s.createdAt.toISOString(),
      updatedAt: s.updatedAt.toISOString(),
    }));
  });

  app.patch('/vaults/:vaultId/signals/:signalId', { preHandler: auth }, async (req) => {
    const { user } = authOf(req);
    const { vaultId, signalId } = parse(z.object({ vaultId: uuid, signalId: uuid }), req.params);
    const body = parse(signalPatch, req.body);
    const access = await requireVault(db, vaultId, user.id);
    if (!access.isAdmin) throw forbidden();
    const [s] = await db
      .select()
      .from(signals)
      .where(and(eq(signals.id, signalId), eq(signals.vaultId, vaultId)));
    if (!s) throw notFound();
    const [entry] = await db
      .select({ branchId: entries.branchId })
      .from(entries)
      .where(
        and(eq(entries.id, s.entryId), eq(entries.vaultId, vaultId), isNull(entries.deletedAt)),
      );
    if (!entry || !access.entry(s.entryId, entry.branchId)) throw notFound();
    if (body.assignedTo) {
      const target = await requireVault(db, vaultId, body.assignedTo).catch(() => null);
      if (!target || !target.isAdmin || !target.entry(s.entryId, entry.branchId))
        throw new AppError(
          400,
          'bad_assignee',
          'The assignee must be an administrator of the vault',
        );
    }
    const [row] = await db
      .update(signals)
      .set({ ...body, updatedAt: new Date() })
      .where(eq(signals.id, signalId))
      .returning();
    await audit(db, `user:${user.id}`, 'signal.update', `signal:${signalId}`, {
      vault: vaultId,
      status: body.status ?? null,
      ...(body.assignedTo !== undefined ? { assignedTo: body.assignedTo } : {}),
    });
    return { id: row!.id, status: row!.status, assignedTo: row!.assignedTo };
  });

  /** История события: создание, смены статуса и ответственного, закрытие — из журнала действий. */
  app.get('/vaults/:vaultId/signals/:signalId/history', { preHandler: auth }, async (req) => {
    const { user } = authOf(req);
    const { vaultId, signalId } = parse(z.object({ vaultId: uuid, signalId: uuid }), req.params);
    const access = await requireVault(db, vaultId, user.id);
    if (!access.isAdmin) throw forbidden();
    const [s] = await db
      .select({ entryId: signals.entryId, branchId: entries.branchId })
      .from(signals)
      .innerJoin(
        entries,
        and(
          eq(entries.id, signals.entryId),
          eq(entries.vaultId, vaultId),
          isNull(entries.deletedAt),
        ),
      )
      .where(and(eq(signals.id, signalId), eq(signals.vaultId, vaultId)));
    if (!s || !access.entry(s.entryId, s.branchId)) throw notFound();
    const rows = await db
      .select()
      .from(ledger)
      .where(eq(ledger.target, `signal:${signalId}`))
      .orderBy(asc(ledger.id))
      .limit(200);
    const detailOf = (d: unknown) => (d ?? {}) as Record<string, unknown>;
    const ids = [
      ...new Set(
        rows.flatMap((r) => [
          r.actor.startsWith('user:') ? r.actor.slice(5) : '',
          String(detailOf(r.detail).assignedTo ?? ''),
        ]),
      ),
    ].filter((x) => /^[0-9a-f-]{36}$/.test(x));
    const people = ids.length
      ? await db
          .select({ id: users.id, name: users.displayName })
          .from(users)
          .where(inArray(users.id, ids))
      : [];
    const names = new Map(people.map((p) => [p.id, p.name]));
    return rows.map((r) => {
      const d = detailOf(r.detail);
      const assigned = typeof d.assignedTo === 'string' ? d.assignedTo : null;
      return {
        at: r.at.toISOString(),
        action: r.action,
        actorName: r.actor.startsWith('user:') ? (names.get(r.actor.slice(5)) ?? null) : null,
        status: typeof d.status === 'string' ? d.status : null,
        assigned: d.assignedTo === undefined ? undefined : assigned,
        assignedName: assigned ? (names.get(assigned) ?? null) : null,
        auto: d.auto === true,
        clientReported: d.clientReported === true,
        reason: typeof d.reason === 'string' ? d.reason : null,
      };
    });
  });

  void config;
};
