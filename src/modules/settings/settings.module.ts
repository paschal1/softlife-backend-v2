import { Module } from '@nestjs/common';
import { SettingsController } from './settings.controller';
import { SettingsService } from './settings.service';
import { TaxesService } from './taxes.service';

@Module({
  controllers: [SettingsController],
  providers: [SettingsService, TaxesService],
})
export class SettingsModule {}
