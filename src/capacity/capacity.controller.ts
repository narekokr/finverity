import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Res } from '@nestjs/common';
import type { Response } from 'express';
import { RequireScopes, Scope } from '../auth/scopes.decorator';
import { IdentifierPipe } from '../common/identifier.pipe';
import { CapacityService } from './capacity.service';
import { CapacityView, ReservationView } from './capacity.views';
import { ReserveDto } from './dto/reserve.dto';

@Controller('programs/:programId')
export class CapacityController {
  constructor(private readonly capacity: CapacityService) {}

  @Get('capacity')
  @RequireScopes(Scope.CapacityRead)
  getCapacity(@Param('programId', IdentifierPipe) programId: string): Promise<CapacityView> {
    return this.capacity.getCapacity(programId);
  }

  /** 201 when a reservation is created, 200 when the request replays an existing one. */
  @Post('reservations')
  @RequireScopes(Scope.CapacityWrite)
  async reserve(
    @Param('programId', IdentifierPipe) programId: string,
    @Body() body: ReserveDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ReservationView> {
    const { reservation, created } = await this.capacity.reserve(programId, body);
    res.status(created ? HttpStatus.CREATED : HttpStatus.OK);
    return reservation;
  }

  @Get('reservations/:invoiceId')
  @RequireScopes(Scope.CapacityRead)
  getReservation(
    @Param('programId', IdentifierPipe) programId: string,
    @Param('invoiceId', IdentifierPipe) invoiceId: string,
  ): Promise<ReservationView> {
    return this.capacity.getReservation(programId, invoiceId);
  }

  @Post('reservations/:invoiceId/release')
  @HttpCode(HttpStatus.OK)
  @RequireScopes(Scope.CapacityWrite)
  release(
    @Param('programId', IdentifierPipe) programId: string,
    @Param('invoiceId', IdentifierPipe) invoiceId: string,
  ): Promise<ReservationView> {
    return this.capacity.release(programId, invoiceId);
  }
}
