import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { AuthContext } from '../../auth/auth.types';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { CreateRoleDto, PermissionInfoDto, RoleDto, UpdateRoleDto } from './dto/roles.dto';
import { RolesService } from './roles.service';

@ApiTags('Roles & permissions')
@ApiBearerAuth()
@Controller('roles')
export class RolesController {
  constructor(private readonly roles: RolesService) {}

  @Get()
  @RequirePermission('roles.manage', 'staff.manage', 'settings.view')
  @ApiOperation({ summary: 'Roles with their permissions and how many staff have each' })
  @ApiOkResponse({ type: [RoleDto] })
  list(): Promise<RoleDto[]> {
    return this.roles.list();
  }

  @Get('permissions')
  @RequirePermission('roles.manage', 'staff.manage', 'settings.view')
  @ApiOperation({ summary: 'Every permission, grouped and described, for the permission grid' })
  @ApiOkResponse({ type: [PermissionInfoDto] })
  catalog(): PermissionInfoDto[] {
    return this.roles.catalog();
  }

  @Post()
  @RequirePermission('roles.manage')
  @ApiOperation({ summary: 'Create a custom role', description: 'e.g. Store keeper, Pharmacist. Only permissions your own role has.' })
  @ApiCreatedResponse({ type: RoleDto })
  create(@CurrentUser() auth: AuthContext, @Body() dto: CreateRoleDto): Promise<RoleDto> {
    return this.roles.create(auth, dto);
  }

  @Patch(':id')
  @RequirePermission('roles.manage')
  @ApiOperation({
    summary: 'Change a role',
    description:
      'Permissions take effect for everyone on the role within 30 seconds. The Owner role cannot change; built-in roles keep their names; ' +
      'a custom role can be deactivated once nobody active has it. You cannot remove your own access to roles.',
  })
  @ApiOkResponse({ type: RoleDto })
  update(@CurrentUser() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateRoleDto): Promise<RoleDto> {
    return this.roles.update(auth, id, dto);
  }
}
