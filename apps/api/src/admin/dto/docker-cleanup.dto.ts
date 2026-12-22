import { ArrayMaxSize, IsArray, IsBoolean, IsOptional, IsString, Matches } from 'class-validator';

export class DockerCleanupDto {
  // Container ids from GET /admin/cleanup. The server re-checks every id and
  // only removes containers that are still stopped and unprotected.
  @IsArray()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  @Matches(/^[a-f0-9]{12,64}$/, { each: true })
  containerIds!: string[];

  @IsOptional()
  @IsBoolean()
  pruneDanglingImages?: boolean;

  @IsOptional()
  @IsBoolean()
  pruneBuildCache?: boolean;
}
