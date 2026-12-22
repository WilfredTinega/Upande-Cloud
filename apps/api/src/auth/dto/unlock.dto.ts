import { IsString, MinLength } from 'class-validator';

// Re-entering the account password to open protected sections (env vars).
export class UnlockDto {
  @IsString()
  @MinLength(1)
  password: string;
}
