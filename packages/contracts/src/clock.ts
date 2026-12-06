import type { Redis } from 'ioredis';

export interface Clock {
  now(): Promise<Date>;
}

const TEST_CLOCK_REDIS_KEY = 'parikshahub:test_clock_iso';

export class InjectableClock implements Clock {
  private fixedDate: Date | null = null;
  private redis: Redis | null;

  constructor(redis?: Redis | null, fixedDate?: Date | null) {
    this.redis = redis ?? null;
    this.fixedDate = fixedDate ?? null;
  }

  setFixedDate(date: Date | null): void {
    this.fixedDate = date;
  }

  async now(): Promise<Date> {
    if (this.fixedDate) {
      return new Date(this.fixedDate.getTime());
    }
    if (this.redis) {
      try {
        const val = await this.redis.get(TEST_CLOCK_REDIS_KEY);
        if (val) {
          const parsed = new Date(val);
          if (!Number.isNaN(parsed.getTime())) {
            return parsed;
          }
        }
      } catch {
        // Fallback to system time if Redis override check fails
      }
    }
    return new Date();
  }
}

export async function setGlobalTestClock(redis: Redis, isoTimestamp: string | null): Promise<void> {
  if (isoTimestamp === null) {
    await redis.del(TEST_CLOCK_REDIS_KEY);
  } else {
    await redis.set(TEST_CLOCK_REDIS_KEY, isoTimestamp);
  }
}
