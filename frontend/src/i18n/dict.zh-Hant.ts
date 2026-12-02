/**
 * i18n 字典（繁體中文）
 *
 * 与 en 同样用 `Record<I18nKey, string>` 钉死键集合；占位符（`{name}`）与简体保持同名。
 * 用词按台港习惯（設定 / 語言 / 排行 / 週線 / 字型密度）。
 */
import type { I18nKey } from './dict.zh-CN';

export const zhHant: Record<I18nKey, string> = {
    'layout.logout.error': '登出失敗，請稍後重試',
    // ─── 導覽列 ───
    'nav.trading': '交易',
    'nav.ranking': '排行榜',
    'nav.profile': '個人中心',

    // ─── 版面：狀態區與按鈕 ───
    'layout.speed.fast': '⏩ 高速回放（1秒=1分鐘）',
    'layout.speed.realtime': '🕐 即時行情',
    'layout.speed.title': 'TICK_INTERVAL_MS 設定',
    'layout.settings': '設定',
    'layout.realm.switch': '切換區服',
    'layout.realm.cn': 'CN · 中國區',
    'layout.realm.hk': 'HK · 香港區',
    'layout.realm.us': 'US · 美國區',
    'layout.theme.toggle': '切換主題',
    'layout.logout': '登出站點帳號',
    'layout.logout.game': '登出遊戲帳號',

    // ─── 頂欄行情列（示例標的簡稱）───
    'ticker.t1': '芯瀾',
    'ticker.c1': '杏花',
    'ticker.e2': '電芯',

    // ─── 設定面板 ───
    'settings.title': '⚙️ 設定',
    'settings.theme': '主題',
    'settings.theme.dark': '深色',
    'settings.theme.light': '淺色',
    'settings.timeframe': '預設週期',
    'settings.anim': '數字動畫',
    'settings.on': '開',
    'settings.off': '關',
    'settings.density': '字型密度',
    'settings.density.standard': '標準',
    'settings.density.compact': '緊湊',
    'settings.voice': '語音提醒',
    'settings.voice.on': '已開啟（波動≥1% 播報）',
    'settings.voice.off': '已關閉',
    'settings.voice.hint': '在 AI 助手卡片切換',
    'settings.language': '語言',

    // ─── 週期名 ───
    'ai.view': '查看持倉',
    'ai.holdings': '持倉',
    'ai.allocation': '股票配置',
    'ai.close': '關閉',
    'ai.failed': '持倉讀取失敗',
    'ai.loading': '正在讀取持倉…',
    'ai.retry': '重試',
    'ai.equity': '淨資產',
    'ai.cash': '現金',
    'ai.debt': '融資負債',
    'ai.collateral': '凍結保證金',
    'ai.stock': '股票',
    'ai.shares': '股數',
    'ai.short': '空頭',
    'ai.value': '持倉市值',
    'ai.weight': '佔淨資產',
    'ai.estimate': '按成本估值',
    'ai.empty': '目前沒有股票持倉',
    'ai.unpriced': '部分持倉缺少報價，淨資產和佔比暫不可用。',
    'ai.botsOnly': '只看機器人',

    'timeframe.intraday': '分時',
    'timeframe.1min': '1分',
    'timeframe.5min': '5分',
    'timeframe.60min': '60分',
    'timeframe.daily': '日線',
    'timeframe.weekly': '週線',
    'timeframe.monthly': '月線',
};
