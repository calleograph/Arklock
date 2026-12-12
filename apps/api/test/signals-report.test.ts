import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { auditedTransaction, audit, setAuditSink } from '../src/audit.js';
import { entries, settings, vaults } from '../src/db/schema.js';
import { createTestApp, TestClient } from './helpers.js';

let fixture: Awaited<ReturnType<typeof createTestApp>>;
let owner: TestClient;
let reader: TestClient;

beforeAll(async () => {
  fixture = await createTestApp();
  owner = new TestClient(fixture.app, 'owner@example.com', 'sample-owner-password-1');
  await owner.register();
  await fixture.database.db.insert(settings).values({ key: 'registration.mode', value: 'open' });
  reader = new TestClient(fixture.app, 'reader@example.com', 'sample-reader-password-1');
  await reader.register();
  await owner.login();
  await reader.login();
});
afterAll(async () => fixture.app.close());

it('rejects stale and incomplete snapshots before adding or closing events, including an empty set of checks', async () => {
  const { id: vaultId, key: vaultKey } = await owner.createSharedVault('Snapshot');
  const { entryId } = await owner.createEntry({}, { vaultId, vaultKey });
  const path = `/vaults/${vaultId}/signals`;
  const versions = { [entryId]: 1 };
  const items = [{ entryId, type: 'weak' }];
  const forwarded: string[] = [];
  setAuditSink(fixture.database.db, (ev) => forwarded.push(ev.action));
  const post = (v: Record<string, number>) =>
    owner.req('POST', path, {
      versions: v,
      items: [{ entryId, type: 'reused' }],
      checkedTypes: ['weak', 'reused'],
    });
  const result = await owner.req('POST', path, { versions, items, checkedTypes: ['weak'] });
  expect(result.json()).toMatchObject({ created: 1, resolved: 0 });
  expect(forwarded).toEqual(['signal.create']);
  expect((await post({})).statusCode).toBe(409);
  expect((await post({ [entryId]: 2 })).json().error.code).toBe('stale_report');
  expect(
    (await owner.req('POST', path, { versions, items: [], checkedTypes: [] })).json().resolved,
  ).toBe(0);
  const list = (await owner.req('GET', path)).json();
  expect(list).toMatchObject([{ entryId, type: 'weak', status: 'open' }]);
  expect((await post(versions)).json()).toMatchObject({ created: 1, resolved: 1 });
  expect((await owner.req('GET', path + '?offset=1')).json()).toMatchObject([
    { type: 'weak', status: 'resolved' },
  ]);
  await fixture.database.db
    .update(entries)
    .set({ deletedAt: new Date() })
    .where(eq(entries.id, entryId));
  expect((await owner.req('GET', path)).json()).toEqual([]);
  expect((await owner.req('GET', path + '/' + list[0].id + '/history')).statusCode).toBe(404);
  expect((await owner.req('PATCH', path + '/' + list[0].id, { status: 'open' })).statusCode).toBe(
    404,
  );
  expect((await post(versions)).statusCode).toBe(409);
});

it('a reader who cannot see the other copy cannot clear a reuse warning or certify the entire vault', async () => {
  const { id: vaultId, key: vaultKey } = await owner.createSharedVault('Scope');
  const { entryId } = await owner.createEntry({}, { vaultId, vaultKey });
  const hidden = await owner.createEntry({}, { vaultId, vaultKey });
  const path = `/vaults/${vaultId}/signals`;
  expect((await owner.addMember(vaultId, reader, 'reader', vaultKey)).statusCode).toBe(204);
  expect(
    (
      await owner.req('PUT', `/vaults/${vaultId}/grants`, {
        targetType: 'entry',
        targetId: hidden.entryId,
        subjectType: 'user',
        subjectId: reader.userId,
        role: 'none',
      })
    ).statusCode,
  ).toBe(200);
  const items = [
    { entryId, type: 'reused' },
    { entryId, type: 'weak' },
  ];
  expect((await owner.req('POST', path, { items, checkedTypes: [] })).json().created).toBe(2);
  const part = await reader.req('POST', path, {
    versions: { [entryId]: 1 },
    items: [],
    checkedTypes: ['weak', 'reused'],
  });
  expect(part.json().resolved).toBe(1);
  const [vault] = await fixture.database.db.select().from(vaults).where(eq(vaults.id, vaultId));
  expect(vault!.signalsReportedAt).toBeNull();
  const events = (await owner.req('GET', path)).json();
  expect(events).toContainEqual(
    expect.objectContaining({ entryId, type: 'reused', status: 'open' }),
  );
  expect(events).toContainEqual(
    expect.objectContaining({ entryId, type: 'weak', status: 'resolved' }),
  );
});

it('does not forward events from a rolled-back transaction', async () => {
  const forwarded: string[] = [];
  const db = fixture.database.db;
  setAuditSink(db, (ev) => forwarded.push(ev.action));
  await expect(
    auditedTransaction(db, async (tx) => {
      await audit(tx, 'system', 'signal.resolve');
      throw new Error('rollback');
    }),
  ).rejects.toThrow('rollback');
  expect(forwarded).toEqual([]);
});
