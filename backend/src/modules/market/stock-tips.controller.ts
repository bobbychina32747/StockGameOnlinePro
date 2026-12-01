import { Body, Controller, Get, Header, HttpCode, Post, Query, UseGuards } from '@nestjs/common';
import { CurrentUser, JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { StockTipsService } from './stock-tips.service';

@UseGuards(JwtAuthGuard)
@Controller('market/stock-tips')
export class StockTipsController {
    constructor(private readonly tips: StockTipsService) {}

    @Get()
    @Header('Cache-Control', 'private, no-store')
    list(@CurrentUser('id') userId: string, @Query('mode') mode: string) {
        return this.tips.list(userId, mode);
    }

    @Post()
    @HttpCode(200)
    send(@CurrentUser('id') userId: string, @Query('mode') mode: string, @Body() body: unknown) {
        return this.tips.send(userId, mode, body);
    }
}
