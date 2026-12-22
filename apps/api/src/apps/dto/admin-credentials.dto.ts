import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

// Administrator login of a deployed app, set from the app page.
export class SetAdminCredentialsDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  username?: string;

  @IsString()
  @MinLength(8, { message: 'Password must be at least 8 characters' })
  @MaxLength(200)
  password: string;
}
