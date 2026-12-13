import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Put } from '@nestjs/common';
import type { AuthContext } from '../../auth/auth.types';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { ApiBearerAuth, ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { CreateLocationDto, LocationDto, LocationHoursDto, SetHoursDto, UpdateLocationDto } from './dto/locations.dto';
import { LocationsService } from './locations.service';

@ApiTags('Locations (branches)')
@ApiBearerAuth()
@Controller('locations')
export class LocationsController {
  constructor(private readonly locations: LocationsService) {}

  @Get()
  @ApiOperation({ summary: 'List branches' })
  @ApiOkResponse({ type: [LocationDto] })
  list(): Promise<LocationDto[]> {
    return this.locations.list();
  }

  @Post()
  @RequirePermission('branches.manage')
  @ApiOperation({ summary: 'Add a branch' })
  @ApiCreatedResponse({ type: LocationDto })
  create(@Body() dto: CreateLocationDto): Promise<LocationDto> {
    return this.locations.create(dto);
  }

  @Patch(':id')
  @RequirePermission('branches.manage')
  @ApiOperation({
    summary: 'Edit or deactivate a branch',
    description: 'Send only what changes. Deactivating needs every till there closed and another active branch. Past sales keep the branch.',
  })
  @ApiOkResponse({ type: LocationDto })
  update(@CurrentUser() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateLocationDto): Promise<LocationDto> {
    return this.locations.update(auth, id, dto);
  }

  @Get(':id/hours')
  @ApiOperation({ summary: "A branch's opening hours" })
  @ApiOkResponse({ type: LocationHoursDto })
  hours(@Param('id', ParseUUIDPipe) id: string): Promise<LocationHoursDto> {
    return this.locations.hours(id);
  }

  @Put(':id/hours')
  @RequirePermission('branches.manage')
  @ApiOperation({
    summary: "Set a branch's opening hours",
    description: 'The whole week at once; days left out are closed. Owners are alerted when a till stays open past closing plus the late-closing buffer.',
  })
  @ApiOkResponse({ type: LocationHoursDto })
  setHours(@CurrentUser() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SetHoursDto): Promise<LocationHoursDto> {
    return this.locations.setHours(auth, id, dto);
  }
}
