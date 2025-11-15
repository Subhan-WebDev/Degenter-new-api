import { IsBooleanString, IsIn, IsInt, IsOptional, IsString, Max, Min } from 'class-validator';

export class GetTokensDto {
  @IsOptional() @IsString()
  search?: string;

  @IsOptional() @IsIn(['mcap','price','fdv','vol','tx','created','traders'])
  sort?: 'mcap'|'price'|'fdv'|'vol'|'tx'|'created'|'traders' = 'mcap';

  @IsOptional() @IsIn(['asc','desc'])
  dir?: 'asc'|'desc' = 'desc';

  // broader at the API layer; controller will clamp to 'best'|'all'
  @IsOptional() @IsIn(['best','uzig','pool','all'])
  priceSource?: 'best'|'uzig'|'pool'|'all' = 'best';

  @IsOptional() @IsIn(['30m','1h','4h','24h'])
  bucket?: '30m'|'1h'|'4h'|'24h' = '24h';

  // legacy style on/off
  @IsOptional() @IsBooleanString()
  includeChange?: 'true'|'false'|'1'|'0' = 'false';

  @IsOptional() @IsInt() @Min(0)
  offset?: number = 0;

  @IsOptional() @IsInt() @Min(1) @Max(500)
  limit?: number = 100;

  // NEW for best-pool echoing & sizing (parity with Express)
  @IsOptional() @IsIn(['true','false','1','0'])
  includeBest?: 'true'|'false'|'1'|'0' = '0';

  @IsOptional() @IsString()
  minBestTvl?: string;   // numeric string -> number in controller

  @IsOptional() @IsString()
  amt?: string;          // numeric string -> number in controller
}
