import { IsEmail, IsIn, IsOptional, IsString, Matches, MinLength } from 'class-validator';

export class AddMemberDto {
  @IsString()
  @Matches(/^[a-z0-9_-]{3,30}$/, {
    message: 'username must be 3–30 chars: lowercase letters, numbers, underscore or hyphen',
  })
  username: string;

  @IsEmail()
  email: string;

  @IsString()
  @MinLength(8)
  password: string;

  @IsOptional()
  @IsIn(['admin', 'member'])
  orgRole?: 'admin' | 'member';
}

export class UpdateMemberDto {
  @IsOptional()
  @IsIn(['admin', 'member'])
  orgRole?: 'admin' | 'member';

  @IsOptional()
  @IsIn(['active', 'suspended'])
  status?: 'active' | 'suspended';
}
