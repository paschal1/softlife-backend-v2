import type { AuthContext } from '../../auth/auth.types';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { RequiresModule } from '../../auth/decorators/requires-module.decorator';
import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../../auth/decorators/require-permission.decorator';
import { TenantDatabase } from '../../database/tenant-database.service';
import { localParts } from '../../jobs/local-time';
import { DailySummaryService } from './daily-summary.service';
import { DailySummaryDto, DailySummaryQueryDto } from './dto/insights.dto';

@ApiTags('Insights')
@ApiBearerAuth()
@RequiresModule('insights')
@Controller('insights')
export class InsightsController {
  constructor(
    private readonly tenantDb: TenantDatabase,
    private readonly summaries: DailySummaryService,
  ) {}

  @Get('daily-summary')
  @RequirePermission('insights.view')
  @ApiOperation({
    summary: 'A business day at a glance (INS-01)',
    description: 'Sales and payment mix, top products, till variances and open tills, credit and repayments, low stock, deliveries and cash with drivers. The same figures as the evening digest.',
  })
  @ApiOkResponse({ type: DailySummaryDto })
  daily(@CurrentUser() auth: AuthContext, @Query() query: DailySummaryQueryDto): Promise<DailySummaryDto> {
    return this.tenantDb.transaction(async (trx) => {
      const org = await trx.selectFrom('organizations').select('timezone').executeTakeFirstOrThrow();
      const date = query.date ?? localParts(new Date(), org.timezone).date;
      const summary = await this.summaries.build(trx, date, org.timezone, query.locationId);
      if (!auth.permissions.has('costs.view')) summary.sales = { ...summary.sales, costMinor: null, grossProfitMinor: null };
      return summary;
    });
  }
}
