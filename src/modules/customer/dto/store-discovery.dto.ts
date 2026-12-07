// store-discovery.dto.ts
import { Type } from 'class-transformer';
import {
  IsOptional, IsNumber, IsString, Min, Max, IsLatitude, IsLongitude,
} from 'class-validator';

export class PaginationDto {
  @IsOptional() @Type(() => Number) @IsNumber() @Min(1)
  page?: number = 1;

  @IsOptional() @Type(() => Number) @IsNumber() @Min(1) @Max(50)
  limit?: number = 10;
}

export class NearbyStoresDto extends PaginationDto {
  @IsLatitude() @Type(() => Number)
  latitude: number;

  @IsLongitude() @Type(() => Number)
  longitude: number;

  @IsOptional() @Type(() => Number) @IsNumber() @Min(0.5) @Max(50)
  radiusKm?: number = 10;
}

export class StoreListDto extends PaginationDto {
  @IsOptional() @IsString()
  search?: string;
}