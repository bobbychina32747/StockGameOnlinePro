import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

export type StockStance = 'bullish' | 'bearish' | 'neutral';

@Entity('game_stock_tips')
@Index('UX_stock_tips_request', ['senderId', 'requestId'], { unique: true })
@Index('IX_stock_tips_sent', ['senderId', 'createdAt'])
@Index('IX_stock_tips_received', ['recipientId', 'createdAt'])
export class StockTip {
    @PrimaryColumn('varchar') id: string;
    @Column('varchar') market: string;
    @Column('varchar') symbol: string;
    @Column('varchar') stance: StockStance;
    @Column('varchar') senderId: string;
    @Column('varchar') recipientId: string;
    @Column('varchar') sender: string;
    @Column('varchar') recipient: string;
    @Column('varchar') requestId: string;
    @Column('varchar') createdAt: string;
}
