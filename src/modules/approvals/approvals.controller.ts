import { Body, Controller, Get, HttpCode, HttpStatus, Post, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { AuthContext } from '../../auth/auth.types';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { ApprovalsService } from './approvals.service';
import { CartEventsService } from './cart-events.service';
import { ApprovalDto, ApprovalRuleDto, CartEventDto, CartEventResultDto, CreateApprovalDto, UpdateApprovalRulesDto } from './dto/approvals.dto';

@ApiTags('Approvals')
@ApiBearerAuth()
@Controller()
export class ApprovalsController {
  constructor(
    private readonly approvals: ApprovalsService,
    private readonly cartEvents: CartEventsService,
  ) {}

  @Post('approvals')
  @ApiOperation({
    summary: "Get a manager's approval at the till",
    description:
      'For actions the till carries out itself (removing an item, clearing a sale). The manager enters their PIN; ' +
      "quote the approvalId when reporting the action. Wrong PINs count toward the manager's lockout.",
  })
  @ApiCreatedResponse({ type: ApprovalDto })
  grant(@CurrentUser() auth: AuthContext, @Body() dto: CreateApprovalDto): Promise<ApprovalDto> {
    return this.approvals.grant(auth, dto);
  }

  @Post('cart-events')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Report an item removed or a sale cleared at the till',
    description: 'Always recorded. If the approval rules wanted a manager and none approved, or a sale with value was cleared without one, owners are alerted. Retry-safe.',
  })
  @ApiOkResponse({ type: CartEventResultDto })
  cartEvent(@CurrentUser() auth: AuthContext, @Body() dto: CartEventDto): Promise<CartEventResultDto> {
    return this.cartEvents.record(auth, dto);
  }

  @Get('settings/approval-rules')
  @RequirePermission('settings.view', 'roles.manage')
  @ApiOperation({ summary: "Which actions need a manager's PIN" })
  @ApiOkResponse({ type: [ApprovalRuleDto] })
  rules(): Promise<ApprovalRuleDto[]> {
    return this.approvals.rules();
  }

  @Put('settings/approval-rules')
  @RequirePermission('roles.manage')
  @ApiOperation({
    summary: 'Change approval rules',
    description: 'Send only the actions to change. Voids and credit-limit overrides are always on. People with approvals.give are never asked to approve themselves.',
  })
  @ApiOkResponse({ type: [ApprovalRuleDto] })
  updateRules(@CurrentUser() auth: AuthContext, @Body() dto: UpdateApprovalRulesDto): Promise<ApprovalRuleDto[]> {
    return this.approvals.updateRules(auth, dto);
  }
}
