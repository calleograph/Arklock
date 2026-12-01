import { setTimeout } from 'node:timers/promises';
import { totp, type TotpParams } from '../../packages/crypto/dist/index.js';

export async function previousTotpCode(params: TotpParams): Promise<string> {
  const interval = (params.period ?? 30) * 1000;
  const remaining = interval - (Date.now() % interval);
  // Подтверждение использует прошлый шаг, а вход — текущий. Оставляем время на отправку формы.
  if (remaining < 4_000) await setTimeout(remaining + 100);
  return totp(params, Date.now() - interval);
}
