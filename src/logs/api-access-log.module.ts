import { Module } from '@nestjs/common';
import { ApiAccessLogService } from './api-access-log.service';
import { ApiAccessController } from './api-access.controller';

@Module({
  providers: [ApiAccessLogService],
  controllers: [ApiAccessController],
  exports: [ApiAccessLogService],
})
export class ApiAccessLogModule {}
