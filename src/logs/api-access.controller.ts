// src/logs/api-access.controller.ts
import { Controller, Get, Query } from '@nestjs/common';
import {
  ApiAccessLogService,
  ApiAccessLogEntry,
} from './api-access-log.service';

@Controller('admin/api-access')
export class ApiAccessController {
  constructor(private readonly logService: ApiAccessLogService) {}

  /**
   * GET /admin/api-access?limit=100
   * Returns the most recent N access logs (newest first).
   */
  @Get()
  getLogs(@Query('limit') limit?: string): ApiAccessLogEntry[] {
    const n = limit ? Number(limit) : 100;
    const safeLimit =
      Number.isFinite(n) && n > 0 ? Math.min(n, 1000) : 100;
    return this.logService.getEntries(safeLimit);
  }
}
