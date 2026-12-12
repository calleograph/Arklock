import { and, eq, gt, inArray, isNotNull, isNull, or } from 'drizzle-orm';
import { loadAccess } from './access.js';
import type { Db } from './db/connect.js';
import {
  circleMembers,
  entries,
  notificationPreferences,
  signals,
  users,
  vaultCircles,
  vaultMembers,
} from './db/schema.js';

/** Один итог на администратора и сейф. Для отложенного письма повторяем выборку только для его адресата. */
export async function signalDigests(db: Db, now: Date, recipient?: string) {
  const members = db
    .select({ vaultId: vaultMembers.vaultId, userId: vaultMembers.userId })
    .from(vaultMembers)
    .where(or(inArray(vaultMembers.role, ['owner', 'admin']), isNotNull(vaultMembers.customRoleId)))
    .union(
      db
        .select({ vaultId: vaultCircles.vaultId, userId: circleMembers.userId })
        .from(vaultCircles)
        .innerJoin(circleMembers, eq(circleMembers.circleId, vaultCircles.circleId))
        .where(or(eq(vaultCircles.role, 'admin'), isNotNull(vaultCircles.customRoleId))),
    )
    .as('members');
  const candidates = await db
    .select({
      vaultId: members.vaultId,
      userId: users.id,
      email: users.email,
      inbox: notificationPreferences.security,
      byMail: notificationPreferences.digestEmail,
    })
    .from(members)
    .innerJoin(users, eq(users.id, members.userId))
    .leftJoin(notificationPreferences, eq(notificationPreferences.userId, users.id))
    .where(
      and(
        isNull(users.disabledAt),
        eq(users.pendingActivation, false),
        or(isNull(users.accessUntil), gt(users.accessUntil, now)),
        recipient
          ? and(eq(users.id, recipient), eq(notificationPreferences.digestEmail, true))
          : undefined,
      ),
    );
  if (!candidates.length) return [];
  const open = await db
    .select({
      vaultId: signals.vaultId,
      entryId: signals.entryId,
      branchId: entries.branchId,
      type: signals.type,
    })
    .from(signals)
    .innerJoin(entries, and(eq(entries.id, signals.entryId), eq(entries.vaultId, signals.vaultId)))
    .where(
      and(
        inArray(signals.vaultId, [...new Set(candidates.map((c) => c.vaultId))]),
        inArray(signals.status, ['open', 'in_progress']),
        isNull(entries.deletedAt),
      ),
    );
  const byVault = new Map<string, typeof open>();
  for (const row of open) {
    const list = byVault.get(row.vaultId);
    if (list) list.push(row);
    else byVault.set(row.vaultId, [row]);
  }
  const summaries = [];
  for (const candidate of candidates) {
    const rows = byVault.get(candidate.vaultId);
    if (!rows || (candidate.inbox === false && !candidate.byMail)) continue;
    const access = await loadAccess(db, candidate.vaultId, candidate.userId, now);
    if (!access.isAdmin) continue;
    const seen = rows.filter((r) => access.entry(r.entryId, r.branchId));
    if (!seen.length) continue;
    const high = seen.filter((r) => r.type === 'compromised' || r.type === 'rotate').length;
    summaries.push({ ...candidate, open: seen.length, high });
  }
  return summaries;
}

export async function digestText(db: Db, now: Date, userId: string, to: string) {
  const summaries = await signalDigests(db, now, userId);
  if (!summaries.length || summaries[0]?.email !== to) return null;
  const open = summaries.reduce((n, d) => n + d.open, 0);
  const high = summaries.reduce((n, d) => n + d.high, 0);
  return [
    `Открытых событий безопасности — ${open}. Из них высокого риска — ${high}.`,
    'Подробности доступны в настройках ваших сейфов в Arklock.',
    '',
    `Open security events — ${open}. High risk — ${high}.`,
    'See your vault settings in Arklock for details.',
  ].join('\n');
}
