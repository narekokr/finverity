import { Module } from '@nestjs/common';
import { CapacityModule } from '../capacity/capacity.module';
import { FxModule } from '../fx/fx.module';
import { TreasuryEventProcessor } from './treasury-event.processor';
import { TreasuryConsumer } from './treasury.consumer';

@Module({
  imports: [CapacityModule, FxModule],
  providers: [TreasuryEventProcessor, TreasuryConsumer],
  exports: [TreasuryEventProcessor],
})
export class TreasuryModule {}
