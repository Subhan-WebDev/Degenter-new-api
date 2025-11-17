import {
  CallHandler,
  ExecutionContext,
  Injectable,
  Logger,
  NestInterceptor,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';
import * as fs from 'fs';
import * as path from 'path';

import {
  ApiAccessLogService,
  ApiAccessLogEntry,
} from '../../logs/api-access-log.service';

const LOG_FILE_PATH =
  process.env.API_ACCESS_LOG_PATH ||
  path.resolve(process.cwd(), 'src', 'logs', 'api-access.log');

@Injectable()
export class ApiAccessLoggerInterceptor implements NestInterceptor {
  private readonly logger = new Logger(ApiAccessLoggerInterceptor.name);
  private initialised = false;

  constructor(private readonly logService: ApiAccessLogService) {
    this.ensureLogFile();
  }

  private ensureLogFile() {
    if (this.initialised) return;
    this.initialised = true;

    try {
      const dir = path.dirname(LOG_FILE_PATH);

      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      if (!fs.existsSync(LOG_FILE_PATH)) {
        fs.writeFileSync(LOG_FILE_PATH, '', { encoding: 'utf8' });
      }

      this.logger.log(`API access log file: ${LOG_FILE_PATH}`);
    } catch (e) {
      this.logger.error(`Failed to prepare log file: ${String(e)}`);
    }
  }

  private writeToFile(entry: ApiAccessLogEntry) {
    try {
      fs.appendFileSync(
        LOG_FILE_PATH,
        JSON.stringify(entry) + '\n',
        { encoding: 'utf8' },
      );
    } catch (e) {
      this.logger.error(`Failed to write to log file: ${String(e)}`);
    }
  }

  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const httpCtx = context.switchToHttp();
    const request = httpCtx.getRequest();
    const { method } = request;

    const pathStr =
      request.originalUrl ||
      request.url ||
      (request.path ? `${request.path}${request._parsedUrl?.search || ''}` : '');

    const apiKey: string | null = (request as any).apiKey ?? null;

    const ipHeader =
      (request.headers['x-forwarded-for'] as string | undefined) || '';
    const ip =
      request.ip ||
      ipHeader.split(',')[0].trim() ||
      request.connection?.remoteAddress ||
      '';

    const userAgent =
      (request.headers['user-agent'] as string | undefined) ?? null;

    return next.handle().pipe(
      tap({
        next: () => {
          const response = httpCtx.getResponse();
          const statusCode: number = response.statusCode;

          const entry: ApiAccessLogEntry = {
            ts: new Date().toISOString(),
            apiKey,
            ip,
            method,
            path: pathStr,
            statusCode,
            userAgent,
          };

          // store in memory (for /admin/api-access)
          this.logService.addEntry(entry);

          // write to src/logs/api-access.log
          this.writeToFile(entry);

          // also in stdout
          this.logger.log('[api-access] ' + JSON.stringify(entry));
        },
        error: (err) => {
          // also log errors (4xx/5xx) to file
          const response = httpCtx.getResponse();
          const statusCode: number = response?.statusCode ?? 500;

          const entry: ApiAccessLogEntry = {
            ts: new Date().toISOString(),
            apiKey,
            ip,
            method,
            path: pathStr,
            statusCode,
            userAgent,
          };

          this.logService.addEntry(entry);
          this.writeToFile(entry);

          this.logger.error(
            '[api-access-error] ' +
              JSON.stringify(entry) +
              ` err=${err?.message ?? err}`,
          );
        },
      }),
    );
  }
}
