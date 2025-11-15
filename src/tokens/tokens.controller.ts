import { Controller, Get, Param, Query, UseInterceptors } from '@nestjs/common';
import { TokensService } from './tokens.service';
import { GetTokensDto } from './dto/get-tokens.dto';
import { GetSwapListDto } from './dto/get-swap-list.dto';
import { GetPoolsDto } from './dto/get-pools.dto';
import { GetHoldersDto } from './dto/get-holders.dto';
import { GetGainLosersDto } from './dto/get-gainlosers.dto';
import { GetOhlcvAdvDto } from './dto/get-ohlcv-adv.dto';
import { RedisCacheInterceptor } from '../common/interceptors/redis-cache.interceptor';
import { CacheTTL } from '../common/decorators/cache-ttl.decorator';

function clampPS(ps?: string): 'best' | 'all' {
  // service for list/gainers/losers only supports 'best' | 'all'
  return ps === 'all' ? 'all' : 'best';
}

@Controller('/tokens')
@UseInterceptors(RedisCacheInterceptor)
export class TokensController {
  constructor(private readonly svc: TokensService) {}

  @Get()
  @CacheTTL(120)
  list(@Query() q: GetTokensDto) {
    const includeChange = q.includeChange === 'true' || q.includeChange === '1';
    return this.svc.listTokens({
      search: q.search,
      sort: (q.sort || 'mcap') as any,
      dir: (q.dir || 'desc') as any,
      priceSource: clampPS(q.priceSource),
      bucket: q.bucket || '24h',
      includeChange,
      limit: q.limit ?? 100,
      offset: q.offset ?? 0,
      includeBest: q.includeBest === '1' || q.includeBest === 'true',
      minBestTvl: q.minBestTvl != null ? Number(q.minBestTvl) : 0,
      amt: q.amt != null ? Number(q.amt) : undefined,
    });
  }

  @Get('/gainers')
  @CacheTTL(10)
  gainers(@Query() q: GetGainLosersDto) {
    return this.svc.gainersOrLosers(
      'gainers',
      clampPS(q.priceSource),
      q.bucket || '24h',
      q.limit ?? 100,
      q.offset ?? 0,
      q.minBestTvl != null ? Number(q.minBestTvl) : 0,
      q.amt != null ? Number(q.amt) : undefined,
    );
  }

  @Get('/losers')
  @CacheTTL(10)
  losers(@Query() q: GetGainLosersDto) {
    return this.svc.gainersOrLosers(
      'losers',
      clampPS(q.priceSource),
      q.bucket || '24h',
      q.limit ?? 100,
      q.offset ?? 0,
      q.minBestTvl != null ? Number(q.minBestTvl) : 0,
      q.amt != null ? Number(q.amt) : undefined,
    );
  }

  @Get('/swap-list')
  @CacheTTL(15)
  swapList(@Query() q: GetSwapListDto) {
    return this.svc.swapList({
      bucket: q.bucket || '24h',
      limit: q.limit ?? 200,
      offset: q.offset ?? 0,
      includeBest: q.includeBest === '1' || q.includeBest === 'true',
      minBestTvl: q.minBestTvl != null ? Number(q.minBestTvl) : 0,
      amt: q.amt != null ? Number(q.amt) : undefined,
    });
  }

  @Get('/:id')
  @CacheTTL(12)
  getOne(@Param('id') id: string, @Query() q: { includeBest?: string; minBestTvl?: string; amt?: string }) {
    return this.svc.getOne(id, {
      priceSource: 'best',
      includeBest: q?.includeBest === '1' || q?.includeBest === 'true',
      minBestTvl: q?.minBestTvl != null ? Number(q.minBestTvl) : 0,
      amt: q?.amt != null ? Number(q.amt) : undefined,
    });
  }

  @Get('/:id/pools')
  @CacheTTL(15)
  pools(@Param('id') id: string, @Query() q: GetPoolsDto) {
    return this.svc.poolsForToken(id, q.bucket || '24h', q.limit ?? 100, q.offset ?? 0, q.includeCaps === '1');
  }

  @Get('/:id/holders')
  @CacheTTL(60)
  holders(@Param('id') id: string, @Query() q: GetHoldersDto) {
    return this.svc.holders(id, q.limit ?? 200, q.offset ?? 0);
  }

  @Get('/:id/security')
  @CacheTTL(300)
  security(@Param('id') id: string) {
    return this.svc.security(id);
  }

  @Get('/:id/ohlcv')
  @CacheTTL(5)
  ohlcv(@Param('id') id: string, @Query() q: GetOhlcvAdvDto) {
    // normalize here to keep service strict typing
    const priceSource =
      q.priceSource === 'all' || q.priceSource === 'pool' ? q.priceSource : 'best';
    return this.svc.ohlcvAdvanced(id, { ...q, priceSource });
  }

  @Get('/:id/best-pool')
  @CacheTTL(15)
  bestPool(@Param('id') id: string, @Query() q: { minBestTvl?: string; amt?: string }) {
    return this.svc.bestPool(id, {
      minBestTvl: q?.minBestTvl != null ? Number(q.minBestTvl) : 0,
      amt: q?.amt != null ? Number(q.amt) : undefined,
    });
  }
}
