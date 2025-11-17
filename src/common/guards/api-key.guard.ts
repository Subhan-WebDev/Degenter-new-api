import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '../../config/config.service';

@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(private readonly cfg: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();

    const headerName = this.cfg.string('API_KEY_HEADER', 'x-api-key').toLowerCase();

    // 1) read from header (Postman, backend services)
    const fromHeader = request.headers[headerName] as string | undefined;

    // 2) read from query param for browsers: ?api_key=...
    const fromQuery = (request.query?.api_key as string | undefined) ?? undefined;

    // prefer header, fallback to query
    const apiKey = fromHeader || fromQuery;

    if (!apiKey) {
      throw new UnauthorizedException('API key missing');
    }

    const raw = this.cfg.string('API_KEYS', '');
    const allowedKeys = raw
      .split(',')
      .map((k) => k.trim())
      .filter((k) => k.length > 0);

    if (allowedKeys.length === 0) {
      throw new UnauthorizedException('API access is not configured');
    }

    if (!allowedKeys.includes(apiKey)) {
      throw new UnauthorizedException('Invalid API key');
    }

    // make it available for logging
    request.apiKey = apiKey;

    return true;
  }
}
