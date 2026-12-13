import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiCreatedResponse, ApiNoContentResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { AuthContext } from '../../auth/auth.types';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { CreateUserDto, SetPinDto, UpdateUserDto, UserDto } from './dto/users.dto';
import { UsersService } from './users.service';

@ApiTags('Users & staff')
@ApiBearerAuth()
@Controller('users')
export class UsersController {
  constructor(private readonly users: UsersService) {}

  @Get()
  @ApiOperation({ summary: 'List staff', description: "Also what a till shows on its \"who's clocking in?\" screen." })
  @ApiOkResponse({ type: [UserDto] })
  list(): Promise<UserDto[]> {
    return this.users.list();
  }

  @Post()
  @RequirePermission('staff.manage')
  @ApiOperation({ summary: 'Add a staff member', description: 'Give a role (roleId from GET /roles) that can\'t do more than yours. A password for back-office access, a PIN for till access, or both.' })
  @ApiCreatedResponse({ type: UserDto })
  create(@CurrentUser() actor: AuthContext, @Body() dto: CreateUserDto): Promise<UserDto> {
    return this.users.create(actor, dto);
  }

  @Patch(':id')
  @RequirePermission('staff.manage')
  @ApiOperation({
    summary: "Change a staff member's role, branches or status",
    description:
      "Only for staff whose role can't do more than yours, and only roles that can't do more than yours. Deactivating signs them out everywhere. You can't change your own role or deactivate yourself.",
  })
  @ApiOkResponse({ type: UserDto })
  update(@CurrentUser() actor: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateUserDto): Promise<UserDto> {
    return this.users.update(actor, id, dto);
  }

  @Put(':id/pin')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Set or reset a PIN', description: 'Staff can set their own; anyone who may manage them can reset it. Also clears a PIN lockout.' })
  @ApiNoContentResponse()
  setPin(@CurrentUser() actor: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SetPinDto): Promise<void> {
    return this.users.setPin(actor, id, dto.pin);
  }
}
