import { base32Encode, totp } from '@arklock/crypto';
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import {
  ledger,
  mfaBackupCodes,
  mfaFactors,
  settings,
  users,
  webauthnCredentials,
} from '../src/db/schema.js';
import { createTestApp, TestClient } from './helpers.js';

let fixture: Awaited<ReturnType<typeof createTestApp>>;
let chief: TestClient;
let fullAdmin: TestClient;
let employee: TestClient;
let withPasskey: TestClient;

const secret = base32Encode(Uint8Array.from({ length: 32 }, (_, i) => i + 1));
const period = 60;
const params = { secret, algorithm: 'SHA-256', period } as const;
const importUrl = (user: TestClient) => `/admin/users/${user.userId}/mfa-import`;
const importBody = (code: string) => ({ secret, algorithm: 'SHA256', period, code });
const factor = (user: TestClient) =>
  fixture.database.db.query.mfaFactors.findFirst({
    where: eq(mfaFactors.userId, user.userId),
  });

beforeAll(async () => {
  fixture = await createTestApp();
  const { app, database } = fixture;
  chief = new TestClient(app, 'chief@example.com', 'chief-password-12345');
  employee = new TestClient(app, 'employee@example.com', 'employee-password-12345');
  fullAdmin = new TestClient(app, 'admin@example.com', 'admin-password-12345');
  withPasskey = new TestClient(app, 'passkey@example.com', 'passkey-password-12345');

  expect((await chief.register()).statusCode).toBe(201);
  await database.db.insert(settings).values({ key: 'registration.mode', value: 'open' });
  for (const client of [employee, fullAdmin, withPasskey]) {
    expect((await client.register()).statusCode).toBe(201);
  }
  await database.db.update(users).set({ role: 'admin' }).where(eq(users.id, fullAdmin.userId));
  for (const client of [chief, employee, fullAdmin, withPasskey]) await client.login();
});

afterEach(() => {
  vi.useRealTimers();
});

afterAll(async () => {
  await fixture.app.close();
});

it('allows only a reauthenticated chief administrator to attach a token to a member', async () => {
  const body = importBody(await totp(params));
  expect((await chief.req('POST', importUrl(employee), body)).json().error.code).toBe(
    'reauth_required',
  );
  expect((await employee.req('POST', importUrl(employee), body)).statusCode).toBe(403);
  expect((await fullAdmin.reqStep('POST', importUrl(employee), body)).statusCode).toBe(403);
  expect((await chief.reqStep('POST', importUrl(fullAdmin), body)).statusCode).toBe(403);
  expect(await factor(employee)).toBeUndefined();
  expect(await factor(fullAdmin)).toBeUndefined();
});

it('rejects invalid profiles and codes without changing an employee’s pending setup', async () => {
  const { database } = fixture;
  vi.useFakeTimers({ toFake: ['Date'] });
  const now = Date.now();
  const body = importBody(await totp(params, now));
  for (const partial of [
    { secret: 'AAAA' },
    { secret: base32Encode(new Uint8Array(64)) },
    { secret: secret + '!' },
    { period: 45 },
    { algorithm: 'SHA512' },
    { code: 'abcdef' },
  ]) {
    const res = await chief.reqStep('POST', importUrl(employee), { ...body, ...partial });
    expect(res.statusCode).toBe(400);
    expect(res.body).not.toContain(secret);
  }

  const updateEmployee = (values: Partial<typeof users.$inferInsert>) =>
    database.db.update(users).set(values).where(eq(users.id, employee.userId));
  try {
    await updateEmployee({ pendingActivation: true });
    expect((await chief.reqStep('POST', importUrl(employee), body)).statusCode).toBe(409);
    await updateEmployee({ pendingActivation: false, disabledAt: new Date() });
    expect((await chief.reqStep('POST', importUrl(employee), body)).statusCode).toBe(409);
    await updateEmployee({ disabledAt: null, accessUntil: new Date(now - 1000) });
    expect((await chief.reqStep('POST', importUrl(employee), body)).statusCode).toBe(409);
  } finally {
    await updateEmployee({ pendingActivation: false, disabledAt: null, accessUntil: null });
  }
  expect(await factor(employee)).toBeUndefined();

  expect((await employee.req('POST', '/auth/mfa/setup')).statusCode).toBe(200);
  const pending = await factor(employee);
  const acceptedCodes = await Promise.all(
    [-1, 0, 1].map((step) => totp(params, now + step * period * 1000)),
  );
  const wrong = ['000000', '111111', '222222', '333333'].find((c) => !acceptedCodes.includes(c))!;
  const res = await chief.reqStep('POST', importUrl(employee), importBody(wrong));
  expect(res.statusCode).toBe(401);
  expect(res.body).not.toContain(secret);
  expect(await factor(employee)).toEqual(pending);
});

it('uses a shared SHA-256 token with 60-second steps for mandatory MFA and rejects replays', async () => {
  const { app, database } = fixture;
  vi.useFakeTimers({ toFake: ['Date'] });
  const stepMs = period * 1000;
  const now = Math.floor(Date.now() / stepMs) * stepMs + 40_000;
  vi.setSystemTime(now);

  const chiefSetup = await chief.req('POST', '/auth/mfa/setup');
  expect(chiefSetup.statusCode).toBe(200);
  expect(
    (await chief.req('POST', '/auth/mfa/enable', { code: await totp(chiefSetup.json(), now) }))
      .statusCode,
  ).toBe(200);
  expect(
    (await chief.req('PUT', '/admin/settings', { 'security.mfaRequired': 'all' })).statusCode,
  ).toBe(200);
  expect((await employee.req('GET', '/vaults')).json().error.code).toBe('mfa_enrollment_required');

  const proof = await totp(params, now - stepMs);
  const [attached, concurrentLogin] = await Promise.all([
    chief.reqStep('POST', importUrl(employee), importBody(proof)),
    employee.loginRaw(),
  ]);
  expect(attached.statusCode).toBe(204);
  expect(attached.body).toBe('');
  const installed = await factor(employee);
  expect(installed?.secretCipher).not.toContain(secret);
  expect(installed?.enabledAt).toBeInstanceOf(Date);
  expect(installed?.lastStep).toBe(Math.floor((now - stepMs) / stepMs));
  expect((await employee.req('GET', '/vaults')).statusCode).toBe(401);
  const concurrent = concurrentLogin.json();
  if (concurrent.token) {
    const revoked = await app.inject({
      method: 'GET',
      url: '/api/v1/vaults',
      headers: { authorization: `Bearer ${concurrent.token}` },
    });
    expect(revoked.statusCode).toBe(401);
  } else {
    expect(concurrent.mfaRequired).toBe(true);
  }
  expect(
    await database.db.query.mfaBackupCodes.findFirst({
      where: eq(mfaBackupCodes.userId, employee.userId),
    }),
  ).toBeUndefined();

  const verify = async (value: string) => {
    const response = await employee.loginRaw();
    expect(response.statusCode).toBe(200);
    const login = response.json();
    expect(login).toMatchObject({ mfaRequired: true, methods: { totp: true } });
    expect(login.token).toBeUndefined();
    return app.inject({
      method: 'POST',
      url: '/api/v1/auth/mfa/verify',
      payload: { challenge: login.challenge, code: value },
    });
  };
  expect((await verify(proof)).json().error.code).toBe('invalid_code');
  const currentCode = await totp(params, now);
  const signedIn = await verify(currentCode);
  expect(signedIn.statusCode).toBe(200);
  employee.token = signedIn.json().token;
  expect((await employee.req('GET', '/vaults')).statusCode).toBe(200);
  expect((await verify(currentCode)).json().error.code).toBe('invalid_code');

  const [event] = await database.db
    .select()
    .from(ledger)
    .where(
      and(eq(ledger.action, 'admin.mfa.import'), eq(ledger.target, `user:${employee.userId}`)),
    );
  expect(event?.actor).toBe(`user:${chief.userId}`);
  const detail = JSON.stringify(event?.detail);
  expect(detail).not.toContain(secret);
  expect(detail).not.toContain(proof);
  const notifications = (await employee.req('GET', '/notifications')).json().items;
  expect(notifications).toEqual(
    expect.arrayContaining([expect.objectContaining({ event: 'admin.mfa.import' })]),
  );
});

it('preserves passkeys and installs at most one concurrent TOTP factor', async () => {
  const { database } = fixture;
  const passkey = {
    id: 'existing-passkey',
    userId: withPasskey.userId,
    name: 'Existing key',
    publicKey: 'AAAA',
  };
  await database.db.insert(webauthnCredentials).values(passkey);
  const profile = { secret, algorithm: 'SHA1', period: 30 };
  const body = { ...profile, code: await totp({ secret }) };
  const responses = await Promise.all([
    chief.reqStep('POST', importUrl(withPasskey), body),
    chief.reqStep('POST', importUrl(withPasskey), body),
  ]);
  expect(responses.map((r) => r.statusCode).sort()).toEqual([204, 409]);
  expect(await factor(withPasskey)).toBeDefined();
  expect(
    await database.db.query.webauthnCredentials.findFirst({
      where: eq(webauthnCredentials.userId, withPasskey.userId),
    }),
  ).toMatchObject(passkey);
  expect((await withPasskey.loginRaw()).json().methods).toEqual({ totp: true, webauthn: true });
});
