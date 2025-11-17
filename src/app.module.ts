// src/app.module.ts
import { Module } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';

import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AppPingController } from './app.ping.controller';
import { ConfigModule } from './config/config.module';
import { PgModule } from './db/pg.module';
import { DbzController } from './db/dbz.controller';
import { RedisModule } from './cache/redis.module';
import { RediszController } from './cache/redisz.controller';
import { TokensModule } from './tokens/tokens.module';
import { CacheDebugController } from './cache/cache.debug.controller';
import { HealthModule } from './health/health.module';
import { TradesModule } from './trades/trades.module';
import { SwapModule } from './swap/swap.module';

// 🔐 API key guard we added previously
import { ApiKeyGuard } from './common/guards/api-key.guard';

// 📝 New logs module + interceptor
import { ApiAccessLogModule } from './logs/api-access-log.module';
import { ApiAccessLoggerInterceptor } from './common/interceptors/api-access-logger.interceptor';

@Module({
  imports: [
    ConfigModule,
    PgModule,
    RedisModule,
    TokensModule,
    HealthModule,
    TradesModule,
    SwapModule,
    ApiAccessLogModule, // 👈 add this
  ],
  controllers: [
    AppController,
    AppPingController,
    DbzController,
    RediszController,
    CacheDebugController,
  ],
  providers: [
    AppService,
    // Global API key guard (all routes protected)
    {
      provide: APP_GUARD,
      useClass: ApiKeyGuard,
    },
    // Global access logger (logs every request)
    {
      provide: APP_INTERCEPTOR,
      useClass: ApiAccessLoggerInterceptor,
    },
  ],
})
export class AppModule {}
