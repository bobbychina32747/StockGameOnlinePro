type Direction = 'bullish' | 'bearish';

export interface RumorBulletin {
    id: string;
    storyId: string;
    verification: 'unverified' | 'confirmed' | 'denied';
    market: string;
    gameDay: number;
    originDay: number;
    targetedSymbol: string;
    publishedAt: string;
    title: string;
    description: string;
    type: Direction | 'neutral';
    impact: Record<string, number>;
    duration: number;
}

interface PendingRumor {
    original: RumorBulletin;
    company: string;
    claim: string;
    confirmed: boolean;
    finding: string;
    direction: Direction;
}

export interface RumorArchive {
    pending: PendingRumor | null;
    history: RumorBulletin[];
}

const reports: ReadonlyArray<{ claim: string; direction: Direction; confirmation: string; clarification: string }> = [
    {
        claim: '大客户续约', direction: 'bullish',
        confirmation: '公司公布续约文件，原定到期的服务合同已延长两年。',
        clarification: '公司披露，本次签署的是例行交付验收单，现有合同的期限和金额均未变动。',
    },
    {
        claim: '系统故障推迟交付', direction: 'bearish',
        confirmation: '公司发布运行通报，调度系统故障已影响本周交付，客户正分批收到新的交付日期。',
        clarification: '公司公布演练记录，流传的停机通知来自备用系统切换演练，当期交付按计划完成。',
    },
    {
        claim: '新增区域服务中心', direction: 'bullish',
        confirmation: '公司刊出新址的开业安排和招聘信息，区域服务团队将于下月开始运营。',
        clarification: '公司说明该地址是临时项目办公室，租期结束后将退租，未获批设立常设服务中心。',
    },
    {
        claim: '核心供应合同涨价', direction: 'bearish',
        confirmation: '公司发布采购合同补充协议，新单价将在下一结算期生效，预计增加经营成本。',
        clarification: '公司出示已签合同的价格条款，流传的报价单来自未中选的投标方，合同单价未变。',
    },
];

export function issueRumor(market: string, day: number, stock: { symbol: string; name: string }): PendingRumor {
    const report = reports[Math.floor(Math.random() * reports.length)];
    const confirmed = Math.random() < 0.5;
    const storyId = `rumor:${market}:${day}:${stock.symbol}`;
    const original: RumorBulletin = {
        id: storyId + ':initial', storyId, verification: 'unverified', market, gameDay: day, originDay: day,
        targetedSymbol: stock.symbol, publishedAt: new Date().toISOString(),
        title: `${stock.name}传出“${report.claim}”消息`,
        description: '市场上出现相关说法，公司尚未发布核实材料。',
        type: 'neutral', impact: {}, duration: 1,
    };
    return {
        original, company: stock.name, claim: report.claim, confirmed,
        finding: confirmed ? report.confirmation : report.clarification,
        direction: confirmed ? report.direction : report.direction === 'bullish' ? 'bearish' : 'bullish',
    };
}

export function resolveRumor(pending: PendingRumor, day: number): RumorBulletin {
    const verification = pending.confirmed ? 'confirmed' : 'denied';
    return {
        ...pending.original, id: pending.original.storyId + ':finding', verification, gameDay: day,
        publishedAt: new Date().toISOString(),
        title: `${pending.company}${pending.confirmed ? '证实' : '澄清'}“${pending.claim}”传闻`,
        description: `跟进第 ${pending.original.originDay} 个交易日的消息。${pending.finding}`,
        type: pending.direction, duration: 2,
    };
}
