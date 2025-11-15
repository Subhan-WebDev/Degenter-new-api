import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Observable, of } from 'rxjs';
import { tap } from 'rxjs/operators';
import * as crypto from 'crypto';
import { createClient, RedisClientType } from 'redis';
import { CACHE_TTL } from '../decorators/cache-ttl.decorator';

const DEBUG = String(process.env.CACHE_DEBUG || '').toLowerCase() === '1';

/** ---- Redis client (singleton) ---- */
let client: RedisClientType | null = null;
let redisReady = false;

(function initRedis() {
  const url = process.env.REDIS_URL; // e.g., rediss://user:pass@host:port
  const useTlsViaUrl = !!url && url.startsWith('rediss://');
  const useTlsViaEnv = process.env.REDIS_TLS === '1';

  const options: any = {};
  if (url) {
    options.url = url;
  } else {
    const host = process.env.REDIS_HOST || '127.0.0.1';
    const port = Number(process.env.REDIS_PORT || 6379);
    const username = process.env.REDIS_USER;
    const password = process.env.REDIS_PASSWORD;
    options.socket = { host, port, tls: useTlsViaEnv };
    if (username) options.username = username;
    if (password) options.password = password;
  }

  if (useTlsViaUrl) {
    options.socket = options.socket || {};
    options.socket.tls = true;
  }

  client = createClient(options);

  client.on('error', (err) => {
    redisReady = false;
    if (DEBUG) console.error('[cache] redis error:', err?.message || err);
  });

  client.on('ready', () => {
    redisReady = true;
    if (DEBUG) console.log('[cache] redis ready');
  });

  client
    .connect()
    .catch((e) => {
      if (DEBUG) console.error('[cache] initial connect failed:', e?.message || e);
    });
})();

/** ---- Interceptor ---- */
@Injectable()
export class RedisCacheInterceptor implements NestInterceptor {
  constructor(private readonly reflector: Reflector) {}

  // Defaults + caps
  private readonly defaultTtlSec = Math.max(1, Number(process.env.CACHE_TTL || 5));
  private readonly maxTtlSec = Math.max(this.defaultTtlSec, Number(process.env.CACHE_TTL_MAX || 300));
  private readonly maxCacheBodyBytes = Math.max(
    32 * 1024,
    Number(process.env.CACHE_MAX_BODY_BYTES || 1_500_000), // ~1.5MB
  );

  async intercept(ctx: ExecutionContext, next: CallHandler): Promise<Observable<any>> {
    const http = ctx.switchToHttp();
    const req = http.getRequest<any>();
    const res = http.getResponse<any>();

    // Only cache GET
    if (!req || String(req.method).toUpperCase() !== 'GET') {
      res?.setHeader?.('X-Cache', 'BYPASS');
      if (DEBUG) console.log('[cache] bypass: non-GET', req?.method);
      return next.handle();
    }

    // Bypass via query/header
    const bypass =
      String(req.query?.__nocache || '').toLowerCase() === '1' ||
      String(req.headers?.['x-cache-bypass'] || '').toLowerCase() === '1';
    if (bypass) {
      res?.setHeader?.('X-Cache', 'BYPASS');
      if (DEBUG) console.log('[cache] bypass: header/query');
      return next.handle();
    }

    // If Redis not ready, bypass
    if (!client || !redisReady) {
      res?.setHeader?.('X-Cache', 'BYPASS');
      if (DEBUG) console.log('[cache] bypass: redis not ready');
      return next.handle();
    }

    // TTL: header > decorator > env
    const headerTtl = Number(req.headers?.['x-cache-ttl'] || NaN);
    const metaTtl = this.reflector.get<number>(CACHE_TTL, ctx.getHandler());
    const baseTtl =
      (Number.isFinite(headerTtl) && headerTtl > 0 ? headerTtl :
      (Number.isFinite(metaTtl) && metaTtl > 0 ? metaTtl : this.defaultTtlSec));
    const ttl = Math.min(baseTtl, this.maxTtlSec);

    // Stable key
    const key = this.makeKey(req);
    if (DEBUG) console.log('[cache] key', key, 'ttl', ttl, 'url', req.originalUrl || req.url);

    // Try HIT
    try {
      const cached = await client!.get(key);
      if (cached) {
        res?.setHeader?.('X-Cache', 'HIT');
        if (DEBUG) {
          const size = Buffer.byteLength(cached);
          console.log('[cache] HIT -> returning cached,', size, 'bytes');
        }
        return of(JSON.parse(cached));
      }
    } catch (e) {
      res?.setHeader?.('X-Cache', 'BYPASS');
      if (DEBUG) console.error('[cache] read error -> bypass:', e?.message || e);
      return next.handle();
    }

    // MISS -> proceed and try to write later
    res?.setHeader?.('X-Cache', 'MISS');
    const jitteredTtl = Math.max(1, Math.round(ttl * (0.8 + Math.random() * 0.4)));

    return next.handle().pipe(
      tap(async (body) => {
        try {
          // Some frameworks set status late; grab again right before write
          const statusCode = res?.statusCode ?? 200;
          if (statusCode !== 200) {
            if (DEBUG) console.log('[cache] skip write: status', statusCode);
            return;
          }

          // Serialize
          let payload: string;
          try {
            payload = JSON.stringify(body);
          } catch (e: any) {
            if (DEBUG) console.error('[cache] stringify failed:', e?.message || e);
            return;
          }

          if (!payload || payload === '{}') {
            if (DEBUG) console.log('[cache] skip write: empty payload');
            return;
          }

          const bytes = Buffer.byteLength(payload);
          if (bytes > this.maxCacheBodyBytes) {
            if (DEBUG) console.log('[cache] skip write: too large', bytes);
            return;
          }

          await client!.setEx(key, jitteredTtl, payload);
          if (DEBUG) console.log('[cache] wrote', bytes, 'bytes, ttl', jitteredTtl);
        } catch (e) {
          if (DEBUG) console.error('[cache] write error (swallowed):', e?.message || e);
        }
      }),
    );
  }

  /** Stable cache key */
  private makeKey(req: any): string {
    const method = String(req.method || 'GET').toUpperCase();
    const url =
      req.originalUrl ||
      req.url ||
      (req.path ? `${req.path}${req._parsedUrl?.search || ''}` : '');

    const varyExtra = String(req.headers?.['x-cache-vary'] || '');
    const raw = `${method}:${url}${varyExtra ? `:${varyExtra}` : ''}`;
    const h = crypto.createHash('sha1').update(raw).digest('hex');
    return `api:${h}`;
  }
}
