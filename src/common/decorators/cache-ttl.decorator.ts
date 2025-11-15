import { SetMetadata } from '@nestjs/common';
export const CACHE_TTL = 'CACHE_TTL';
export const CacheTTL = (seconds: number) => SetMetadata(CACHE_TTL, seconds);
