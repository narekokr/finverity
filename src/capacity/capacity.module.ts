import { Module } from '@nestjs/common';
import { FxModule } from '../fx/fx.module';
import { CapacityController } from './capacity.controller';
import { CapacityRepository } from './capacity.repository';
import { CapacityService } from './capacity.service';

@Module({
  imports: [FxModule],
  controllers: [CapacityController],
  providers: [CapacityRepository, CapacityService],
  exports: [CapacityRepository],
})
export class CapacityModule {}
