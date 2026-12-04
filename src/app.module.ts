import { Module } from '@nestjs/common';
import { AuthModule } from './auth/auth.module';
import { CapacityModule } from './capacity/capacity.module';
import { AppConfigModule } from './config/config.module';
import { DatabaseModule } from './database/database.module';
import { TreasuryModule } from './treasury/treasury.module';

@Module({
  imports: [AppConfigModule, DatabaseModule, AuthModule, CapacityModule, TreasuryModule],
})
export class AppModule {}
