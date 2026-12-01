import { and, eq, inArray } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AppContext } from '../context.js';
import {
  apiTokens,
  mfaFactors,
  sessions,
  settings,
  users,
  webauthnCredentials,
} from '../db/schema.js';
import { AppError, unauthorized } from '../errors.js';
import { expireAccounts, expiredNow } from '../account-expiry.js';
import { isEnrolled, mfaChallenge, mfaPolicy } from './mfa.js';
import { randomB64url, sha256Hex } from '../security.js';
import { ldapIdentityProfile, readLdapProfiles } from './ldap-profiles.js';

async function assertDirectoryActive(
  ctx: AppContext,
  user: Pick<typeof users.$inferSelect, 'authSource' | 'externalId'>,
): Promise<void> {
  if (user.authSource !== 'ldap') return;
  const profileId = ldapIdentityProfile(user.externalId);
  if (!(await readLdapProfiles(ctx.db)).some((p) => p.id === profileId && p.enabled))
    throw unauthorized();
}

/** Предельная длительность сеанса для вошедших через SAML (часы; 0 — не ограничена). Значение кэшируется на полминуты. */
export async function samlSessionHours(ctx: AppContext): Promise<number> {
  const now = Date.now();
  if (ctx.samlPolicy && ctx.samlPolicy.until > now) return ctx.samlPolicy.hours;
  const [row] = await ctx.db.select().from(settings).where(eq(settings.key, 'sso.saml'));
  const hours = Number(
    (row?.value as { maxSessionHours?: number } | undefined)?.maxSessionHours ?? 0,
  );
  ctx.samlPolicy = { hours: Number.isFinite(hours) ? hours : 0, until: now + 30_000 };
  return ctx.samlPolicy.hours;
}

const limitsCache = new WeakMap<
  AppContext,
  { idleHours: number; maxHours: number; until: number }
>();

/**
 * Сроки сеанса из настроек администратора: бездействие (`session.idleHours`) и предельная длительность от входа
 * (`session.maxHours`, 0 — не ограничена). Без настройки действует SESSION_IDLE_HOURS. Значения кэшируются на 3 секунды.
 */
export async function sessionLimits(
  ctx: AppContext,
  now = Date.now(),
): Promise<{ idleMs: number; maxMs: number }> {
  const cached = limitsCache.get(ctx);
  if (cached && cached.until > now)
    return { idleMs: cached.idleHours * 3_600_000, maxMs: cached.maxHours * 3_600_000 };
  const rows = await ctx.db
    .select()
    .from(settings)
    .where(inArray(settings.key, ['session.idleHours', 'session.maxHours']));
  const value = (key: string) => Number(rows.find((r) => r.key === key)?.value);
  const idle = value('session.idleHours');
  const max = value('session.maxHours');
  const idleHours = Number.isFinite(idle) && idle > 0 ? idle : ctx.config.SESSION_IDLE_HOURS;
  const maxHours = Number.isFinite(max) && max > 0 ? max : 0;
  limitsCache.set(ctx, { idleHours, maxHours, until: now + 3000 });
  return { idleMs: idleHours * 3_600_000, maxMs: maxHours * 3_600_000 };
}

/** Сбрасывает кэш сроков сеанса: новое значение действует сразу после сохранения настройки. */
export function resetSessionLimitsCache(ctx: AppContext): void {
  limitsCache.delete(ctx);
}

export interface AuthInfo {
  user: typeof users.$inferSelect;
  session: typeof sessions.$inferSelect;
  /** Запрос выполнен по токену API, а не по сессии. */
  viaToken?: boolean;
}

declare module 'fastify' {
  interface FastifyRequest {
    auth?: AuthInfo;
  }
}

const MFA_EXEMPT = [
  '/api/v1/auth/mfa',
  '/api/v1/auth/me',
  '/api/v1/auth/logout',
  '/api/v1/auth/policy',
  // «Простой вход»: секрет лишь открывает ключи в браузере, данные при этом по-прежнему закрыты политикой
  '/api/v1/auth/managed-secret',
];
const TOKEN_RE = /^Bearer (aks_[A-Za-z0-9_-]{43})$/;
const API_TOKEN_RE = /^Bearer (akt_[A-Za-z0-9_-]{43})$/;

/**
 * Что разрешено токену API. Токен не заменяет сессию человека: он не управляет учётной записью, вторым фактором,
 * сеансами и другими токенами, не использует административные маршруты и не открывает данные (ключей у него нет).
 */
const TOKEN_ALLOWED = [
  '/api/v1/vaults',
  '/api/v1/directory',
  '/api/v1/handoffs',
  '/api/v1/security/range',
  '/api/v1/auth/me',
  '/api/v1/auth/policy',
  '/api/v1/auth/params',
  '/api/v1/key-log',
];

/** Токен API: проверка срока, отзыва, отключённого пользователя, области действия (read — только чтение). */
async function authenticateToken(ctx: AppContext, req: FastifyRequest, token: string) {
  const [row] = await ctx.db
    .select({ token: apiTokens, user: users })
    .from(apiTokens)
    .innerJoin(users, eq(users.id, apiTokens.userId))
    .where(eq(apiTokens.tokenHash, sha256Hex(token)))
    .limit(1);
  const now = Date.now();
  if (
    !row ||
    row.token.revokedAt ||
    row.user.disabledAt ||
    (row.token.expiresAt && row.token.expiresAt.getTime() <= now) ||
    (await expiredNow(ctx.db, row.user, now))
  )
    throw unauthorized();
  await assertDirectoryActive(ctx, row.user);
  const path = req.url.split('?')[0] ?? '';
  if (!TOKEN_ALLOWED.some((p) => path === p || path.startsWith(p + '/')))
    throw new AppError(403, 'token_not_allowed', 'This endpoint cannot be used with an API token');
  if (row.token.scope === 'read' && req.method !== 'GET' && req.method !== 'HEAD')
    throw new AppError(403, 'token_read_only', 'This token is read-only');
  if (!row.token.lastUsedAt || now - row.token.lastUsedAt.getTime() > 60_000)
    await ctx.db
      .update(apiTokens)
      .set({ lastUsedAt: new Date(now) })
      .where(eq(apiTokens.id, row.token.id));
  // Политика обязательного MFA распространяется и на токены пользователя: пока фактор не настроен, доступ закрыт
  const policy = await mfaPolicy(ctx);
  if (
    (policy === 'all' || (policy === 'admins' && row.user.role === 'admin')) &&
    !(await isEnrolled(ctx, row.user.id))
  )
    throw new AppError(403, 'mfa_enrollment_required', 'Set up two-factor authentication first');
  // Для кода, ожидающего сессию, токен представляется условной сессией (идентификатор — токена)
  const session = {
    id: row.token.id,
    userId: row.user.id,
    tokenHash: row.token.tokenHash,
    createdAt: row.token.createdAt,
    lastSeenAt: new Date(now),
    expiresAt: row.token.expiresAt ?? new Date(now + 86_400_000),
    revokedAt: null,
    ip: req.ip ?? null,
    userAgent: null,
  } as typeof sessions.$inferSelect;
  req.auth = { user: row.user, session, viaToken: true };
}

export async function createSession(
  ctx: AppContext,
  userId: string,
  ip: string | null,
  userAgent: string | null,
) {
  const [user] = await ctx.db.select().from(users).where(eq(users.id, userId));
  // все способы входа выдают сеанс здесь: истёкшая учётная запись не входит ни паролем, ни через каталог или SSO
  if (!user || user.disabledAt || (await expiredNow(ctx.db, user, Date.now())))
    throw unauthorized();
  await assertDirectoryActive(ctx, user);
  return insertSession(ctx, userId, ip, userAgent);
}

async function insertSession(
  ctx: AppContext,
  userId: string,
  ip: string | null,
  userAgent: string | null,
) {
  const token = `aks_${randomB64url(32)}`;
  const now = Date.now();
  const expiresAt = new Date(now + ctx.config.SESSION_MAX_DAYS * 86_400_000);
  const id = crypto.randomUUID();
  await ctx.db.insert(sessions).values({
    id,
    userId,
    tokenHash: sha256Hex(token),
    expiresAt,
    ip,
    userAgent: userAgent?.slice(0, 300) ?? null,
  });
  return { id, token, expiresAt };
}

export async function beginSignIn(
  ctx: AppContext,
  userId: string,
  ip: string | null,
  userAgent: string | null,
) {
  const result = await ctx.db.transaction(async (tx) => {
    // Подключение аппаратного фактора берёт ту же блокировку перед отзывом сеансов.
    const [user] = await tx.select().from(users).where(eq(users.id, userId)).for('update');
    if (!user || user.disabledAt) throw unauthorized();
    if (user.accessUntil && user.accessUntil.getTime() <= Date.now()) return null;
    const signIn = { ...ctx, db: tx };
    await assertDirectoryActive(signIn, user);
    if (await isEnrolled(signIn, userId)) return { challenge: await mfaChallenge(signIn, userId) };
    return { session: await insertSession(signIn, userId, ip, userAgent) };
  });
  if (!result) {
    await expireAccounts(ctx.db);
    throw unauthorized();
  }
  return result;
}

/** preHandler: требует действительную сессию. Токен хранится в БД только как SHA-256. */
export function requireAuth(ctx: AppContext) {
  return async (req: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    const t = API_TOKEN_RE.exec(req.headers.authorization ?? '');
    if (t) return authenticateToken(ctx, req, t[1]!);
    const m = TOKEN_RE.exec(req.headers.authorization ?? '');
    if (!m) throw unauthorized();
    const [row] = await ctx.db
      .select({ session: sessions, user: users })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.userId))
      .where(eq(sessions.tokenHash, sha256Hex(m[1]!)))
      .limit(1);
    if (!row) throw unauthorized();
    await assertDirectoryActive(ctx, row.user);
    const now = Date.now();
    // сроки из настроек администратора, а не только из переменных окружения
    const { idleMs, maxMs } = await sessionLimits(ctx, now);
    if (
      row.session.revokedAt ||
      row.user.disabledAt ||
      (await expiredNow(ctx.db, row.user, now)) ||
      row.session.expiresAt.getTime() <= now ||
      row.session.lastSeenAt.getTime() + idleMs <= now ||
      (maxMs > 0 && row.session.createdAt.getTime() + maxMs <= now)
    ) {
      throw unauthorized();
    }
    if (row.user.authSource === 'saml') {
      // Повторная проверка у провайдера идентификации не реже заданного срока
      const hours = await samlSessionHours(ctx);
      if (hours > 0 && row.session.createdAt.getTime() + hours * 3_600_000 <= now)
        throw unauthorized();
    }
    if (now - row.session.lastSeenAt.getTime() > 60_000) {
      await ctx.db
        .update(sessions)
        .set({ lastSeenAt: new Date(now) })
        .where(and(eq(sessions.id, row.session.id)));
    }
    // Политика обязательного MFA: пока второй фактор не настроен, доступны только страницы его настройки
    const policy = await mfaPolicy(ctx);
    if (policy === 'all' || (policy === 'admins' && row.user.role === 'admin')) {
      const path = req.url.split('?')[0] ?? '';
      if (!MFA_EXEMPT.some((p) => path === p || path.startsWith(p + '/'))) {
        // Импорт фактора и отзыв старого сеанса должны быть видны в одном снимке.
        const [state] = await ctx.db
          .select({
            revokedAt: sessions.revokedAt,
            totp: mfaFactors.enabledAt,
            passkey: webauthnCredentials.id,
          })
          .from(sessions)
          .leftJoin(mfaFactors, eq(mfaFactors.userId, sessions.userId))
          .leftJoin(webauthnCredentials, eq(webauthnCredentials.userId, sessions.userId))
          .where(eq(sessions.id, row.session.id))
          .limit(1);
        if (!state || state.revokedAt) throw unauthorized();
        if (!state.totp && !state.passkey)
          throw new AppError(
            403,
            'mfa_enrollment_required',
            'Set up two-factor authentication first',
          );
      }
    }
    req.auth = row;
  };
}

export function authOf(req: FastifyRequest): AuthInfo {
  if (!req.auth) throw unauthorized();
  return req.auth;
}
