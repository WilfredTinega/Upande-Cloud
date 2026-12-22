import { IsEmail, IsOptional, IsString, MaxLength, MinLength, ValidateIf } from 'class-validator';

export class RegisterDto {
  @IsString()
  @MinLength(1)
  @MaxLength(50)
  firstName: string;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  lastName?: string;

  @IsEmail()
  email: string;

  @IsString()
  @MinLength(8)
  password: string;

  // Join an existing organization by slug…
  @ValidateIf((o: RegisterDto) => !o.organizationName)
  @IsString()
  @MinLength(2)
  organizationSlug?: string;

  // …or ask for a new one. Either way the account waits for an admin's approval.
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(80)
  organizationName?: string;
}
