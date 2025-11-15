import { IsIn, IsInt, IsOptional, IsString, Max, Min } from 'class-validator';

export class GetOhlcvAdvDto {
  @IsOptional() @IsString()
  tf?: string = '1m';

  @IsOptional() @IsIn(['price','mcap'])
  mode?: 'price'|'mcap' = 'price';

  @IsOptional() @IsIn(['native','usd'])
  unit?: 'native'|'usd' = 'native';

  // wider here; controller will normalize to 'best' | 'all' | 'pool'
  @IsOptional() @IsIn(['best','uzig','pool','all'])
  priceSource?: 'best'|'uzig'|'pool'|'all' = 'best';

  @IsOptional() @IsString()
  poolId?: string;

  @IsOptional() @IsString()
  pair?: string;

  @IsOptional() @IsIn(['prev','zero','none'])
  fill?: 'prev'|'zero'|'none' = 'none';

  @IsOptional() @IsString()
  from?: string;

  @IsOptional() @IsString()
  to?: string;

  @IsOptional() @IsString()
  span?: string;

  @IsOptional() @IsInt() @Min(1) @Max(5000)
  window?: number;

  // optional – best-pool tuning
  @IsOptional() @IsString()
  minBestTvl?: string;

  @IsOptional() @IsString()
  amt?: string;
}
