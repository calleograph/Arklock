import { describe, expect, it } from 'vitest';
import { AttemptLimiter } from '../src/rateLimit.js';

describe('AttemptLimiter', () => {
  it('drops expired keys once the map grows past 10000 entries', () => {
    let now = 0;
    const limiter = new AttemptLimiter(3, 1000, () => now);
    for (let i = 0; i < 10_000; i++) limiter.fail(`ip-${i}`);
    now = 5000;
    limiter.fail('fresh');
    expect(limiter.retryAfter('ip-0')).toBe(0);
    expect((limiter as unknown as { hits: Map<string, number[]> }).hits.size).toBe(1);
  });

  it('keeps keys whose attempts are still inside the window', () => {
    const now = 0;
    const limiter = new AttemptLimiter(1, 1000, () => now);
    for (let i = 0; i < 10_001; i++) limiter.fail(`ip-${i}`);
    expect(limiter.retryAfter('ip-10000')).toBeGreaterThan(0);
  });
});
