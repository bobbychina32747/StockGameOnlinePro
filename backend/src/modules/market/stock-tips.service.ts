import { BadRequestException, ConflictException, ForbiddenException, HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';
import { StockStance, StockTip } from '../../infrastructure/database/entities/stock-tip.entity';

type TipInput = Pick<StockTip, 'symbol' | 'stance' | 'recipient' | 'requestId'>;
const allowedFields = new Set(['symbol', 'stance', 'recipient', 'requestId']);
const sendLimitPerMinute = 10;

function requireMarket(mode: string) {
    if (!['CN', 'HK', 'US'].includes(mode)) throw new BadRequestException('请选择有效区服');
}

function parseInput(value: unknown): TipInput {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !allowedFields.has(k))) {
        throw new BadRequestException('仅支持发送个股的预设观点');
    }
    const { symbol, stance, recipient, requestId } = value as Record<string, unknown>;
    if (typeof symbol !== 'string' || !symbol.length || symbol.length > 32 ||
        typeof recipient !== 'string' || !recipient.trim() || recipient.trim().length > 50 ||
        typeof stance !== 'string' || !['bullish', 'bearish', 'neutral'].includes(stance) ||
        typeof requestId !== 'string' || !/^[a-zA-Z0-9._:-]{8,128}$/.test(requestId)) {
        throw new BadRequestException('股票、收件人、观点或请求编号无效');
    }
    return { symbol, stance: stance as StockStance, recipient: recipient.trim(), requestId };
}

@Injectable()
export class StockTipsService {
    constructor(@InjectDataSource() private readonly db: DataSource) {}

    private async requireAccount(manager: EntityManager, userId: string, market: string) {
        const [account] = await manager.sql<{username:string}[]>`
            SELECT u.username FROM users u JOIN accounts a ON a."userId" = u.id
            WHERE u.id = ${userId} AND a."marketMode" = ${market} AND u."isActive" = TRUE`;
        if (!account) throw new ForbiddenException('当前账号在此区服没有可用角色');
        return account;
    }

    async list(userId: string, market: string) {
        requireMarket(market);
        await this.requireAccount(this.db.manager, userId, market);
        const items = await this.db.getRepository(StockTip).find({
            select: { id:true, symbol:true, stance:true, sender:true, recipient:true, createdAt:true },
            where: [{ market, senderId:userId }, { market, recipientId:userId }],
            order: { createdAt:'DESC', id:'DESC' }, take:100,
        });
        return { items };
    }

    async send(userId: string, market: string, value: unknown) {
        requireMarket(market);
        const input = parseInput(value);
        if (this.db.options.type === 'postgres') {
            // A writable PostgreSQL connection per request needs a shared lock per sender.
            return this.db.transaction(async manager => {
                await manager.sql`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
                return this.save(manager, userId, market, input);
            });
        }
        return this.save(this.db.manager, userId, market, input);
    }

    private async save(manager: EntityManager, userId: string, market: string, input: TipInput) {
        const sender = await this.requireAccount(manager, userId, market);
        if (sender.username === input.recipient) throw new BadRequestException('不能向自己发送观点');
        const repo = manager.getRepository(StockTip);
        const requestKey = { senderId:userId, requestId:input.requestId };
        const existing = await repo.findOneBy(requestKey);
        if (existing) return this.replay(existing, market, input);

        const [stock] = await manager.sql<{id:string}[]>`SELECT id FROM stocks WHERE symbol = ${input.symbol} AND market = ${market} AND "isActive" = TRUE`;
        if (!stock) throw new BadRequestException('请选择本区有效股票');
        const [recipient] = await manager.sql<{id:string;username:string}[]>`
            SELECT u.id, u.username FROM users u JOIN accounts a ON a."userId" = u.id
            WHERE u.username = ${input.recipient} AND a."marketMode" = ${market} AND u."isActive" = TRUE`;
        if (!recipient || recipient.id === userId) throw new BadRequestException('请输入本区其他玩家的游戏用户名');
        const now = Date.now();
        // SQLite serializes writes. Keeping the quota check inside the INSERT also covers parallel requests.
        await manager.sql`
            INSERT INTO game_stock_tips (id, market, symbol, stance, "senderId", "recipientId", sender, recipient, "requestId", "createdAt")
            SELECT ${randomUUID()}, ${market}, ${input.symbol}, ${input.stance}, ${userId}, ${recipient.id}, ${sender.username}, ${recipient.username}, ${input.requestId}, ${new Date(now).toISOString()}
            WHERE (SELECT COUNT(*) FROM game_stock_tips WHERE "senderId" = ${userId} AND "createdAt" > ${new Date(now - 60_000).toISOString()}) < ${sendLimitPerMinute}
            ON CONFLICT ("senderId", "requestId") DO NOTHING`;
        const saved = await repo.findOneBy(requestKey);
        if (!saved) throw new HttpException('发送过于频繁，请稍后再试', HttpStatus.TOO_MANY_REQUESTS);
        return this.replay(saved, market, input);
    }

    private replay(tip: StockTip, market: string, input: TipInput) {
        if (tip.market !== market || tip.symbol !== input.symbol || tip.stance !== input.stance || tip.recipient !== input.recipient) {
            throw new ConflictException('该请求编号已用于其他观点');
        }
        return { success:true };
    }
}
