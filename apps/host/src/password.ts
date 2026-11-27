import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { TRPCError } from '@trpc/server';
import type { OrbitStore, PasswordRecord } from './store.js';

const hash = promisify(scrypt);
const digestLength = 64;
const attemptWindow = 60_000;

export class HostPassword {
  private generation = new AbortController();
  private readonly attempts = new Map<string, { count: number; expires: number }>();
  private pending = 0;

  private constructor(private readonly store: OrbitStore, private record: PasswordRecord, readonly minLength: number) {}

  static async open(store: OrbitStore, initial: string | undefined, remote: boolean) {
    const minLength = remote ? 12 : 4;
    let record = store.password();
    if (!record) {
      const value = initial ?? '1234';
      HostPassword.validate(value, minLength);
      record = await HostPassword.encode(value);
      store.savePassword(record);
    }
    if (record.length < minLength) {
      throw new Error(`当前密码至少需要 ${minLength} 个字符才能启用远程连接，请先在本机修改密码。`);
    }
    return new HostPassword(store, record, minLength);
  }

  private static validate(value: string, minLength: number) {
    if (value.length < minLength || value.length > 256 || !value.trim()) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: `密码须为 ${minLength} 至 256 个字符。` });
    }
  }

  private static async encode(value: string): Promise<PasswordRecord> {
    const salt = randomBytes(16).toString('hex');
    const digest = (await hash(value, salt, digestLength) as Buffer).toString('hex');
    return { salt, digest, length: value.length };
  }

  async verify(value: string | undefined, source: string) {
    if (!value || value.length < this.minLength || value.length > 256) return;
    const now = Date.now();
    const previous = this.attempts.get(source);
    if (this.pending >= 8 || (previous && previous.expires > now && previous.count >= 10)) {
      throw new TRPCError({ code: 'TOO_MANY_REQUESTS', message: '连接尝试过多，请稍后重试。' });
    }

    const record = this.record;
    const signal = this.generation.signal;
    this.pending++;
    try {
      const candidate = await hash(value, record.salt, digestLength) as Buffer;
      if (signal.aborted) return;
      if (timingSafeEqual(candidate, Buffer.from(record.digest, 'hex'))) {
        this.attempts.delete(source);
        return signal;
      }
      const latest = this.attempts.get(source);
      if (latest && latest.expires > now) {
        latest.count++;
      } else {
        if (this.attempts.size >= 1024) this.attempts.delete(this.attempts.keys().next().value!);
        this.attempts.set(source, { count: 1, expires: now + attemptWindow });
      }
    } finally {
      this.pending--;
    }
  }

  async change(value: string, access: AbortSignal) {
    HostPassword.validate(value, this.minLength);
    const record = await HostPassword.encode(value);
    if (access.aborted) throw new TRPCError({ code: 'UNAUTHORIZED', message: '密码已修改，请重新连接。' });
    this.store.savePassword(record);
    this.record = record;
    const previous = this.generation;
    this.generation = new AbortController();
    this.attempts.clear();
    previous.abort();
  }
}
