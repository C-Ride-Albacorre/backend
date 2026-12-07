// get-home-feed.dto.ts
import { Type } from 'class-transformer';
import { IsOptional, IsLatitude, IsLongitude, IsInt, Min, Max } from 'class-validator';

export class GetHomeFeedDto {
  // Optional — if omitted, "nearby" falls back to popular/default city
  @IsOptional() @IsLatitude() @Type(() => Number)
  latitude?: number;

  @IsOptional() @IsLongitude() @Type(() => Number)
  longitude?: number;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(20)
  sectionLimit?: number = 6;   // items per carousel
}