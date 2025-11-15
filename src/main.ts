import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { RedisCacheInterceptor } from './common/interceptors/redis-cache.interceptor';
import { Reflector } from '@nestjs/core';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.useGlobalInterceptors(new RedisCacheInterceptor(app.get(Reflector)));
  await app.listen(3000);
}
bootstrap();
