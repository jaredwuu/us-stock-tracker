import * as vscode from 'vscode';
import YahooFinance from 'yahoo-finance2';
import { buildLiveStockHTML } from './webview/livePanelHtml';

interface AnalystRatings {
  strongBuy: number;
  buy: number;
  hold: number;
  sell: number;
  strongSell: number;
}

interface PricePoint {
  timestamp: number;
  close: number;
  session: 'pre' | 'regular' | 'post';
}

type ChartRangeKey = 'day' | '5d' | '1m' | '3m' | '1y' | '3y';

interface ChartRangeConfig {
  range: string;
  interval: string;
  includePrePost: boolean;
}

interface StockQuote {
  symbol: string;
  price: number;
  previousClose: number;
  change: number;
  changePercent: number;
  open: number;
  dayHigh: number;
  dayLow: number;
  volume: number;
  marketCap: number;
  fiftyTwoWeekHigh: number;
  fiftyTwoWeekLow: number;
  longName: string;
  marketState: string;
  currency: string;
  recommendationKey: string;
  recommendationMean: number | null;
  targetMeanPrice: number | null;
  forwardPE: number | null;
  pegRatio: number | null;
  revenueGrowthYoY: number | null;
  epsGrowthYoY: number | null;
  debtToEquity: number | null;
  freeCashFlow: number | null;
  ma20: number | null;
  ma50: number | null;
  ma200: number | null;
  rsi14: number | null;
  earningsDate: string | null;
  earningsDaysLeft: number | null;
  decisionScore: number;
  decisionSignal: 'Buy Bias' | 'Neutral' | 'Reduce Risk';
  decisionNotes: string[];
  simpleAction: 'Buy' | 'Hold' | 'Sell';
  simpleConfidence: number;
  simpleReason: string;
  suggestedBuyShares: number;
  suggestedBuyAmount: number;
  suggestedBuyPrice: number;
  suggestedSellPercent: number;
  suggestedSellShares: number;
  suggestedSellAmount: number;
  suggestedSellPrice: number;
  suggestedTakeProfitPrice: number;
  suggestedStopLossPrice: number;
  currentPositionShares: number;
  currentPositionAvgCost: number;
  currentPositionPercent: number;
  targetPositionPercent: number;
  analystRatings: AnalystRatings;
  historyByRange: Record<ChartRangeKey, PricePoint[]>;
  timestamp: Date;
}

interface SymbolRiskConfig {
  takeProfitPercent: number;
  stopLossPercent: number;
}

interface SymbolPriceAlertConfig {
  above: number | null;
  below: number | null;
}

const yahooFinance = new YahooFinance({ suppressNotices: ['yahooSurvey'] });

let statusBarItem: vscode.StatusBarItem;
let refreshTimer: NodeJS.Timeout | undefined;
let lastQuote: StockQuote | undefined;
let isLoading = false;
let activeSymbol = 'GOOGL';
let watchlistSymbols: string[] = ['GOOGL'];
let watchlistGroups: Record<string, string[]> = { Default: ['GOOGL'] };
let activeGroup = 'Default';
let activeSymbolIndex = 0;
let livePanel: vscode.WebviewPanel | undefined;
let livePanelTimer: NodeJS.Timeout | undefined;
let livePanelSymbol: string | undefined;
let pendingLivePanelQuote: StockQuote | undefined;
const DEFAULT_WATCHLIST_GROUP = 'Default';
const triggeredPriceAlertKeys = new Set<string>();
const lastSignalBySymbol = new Map<string, StockQuote['decisionSignal']>();

interface LivePanelQuoteMessage {
  type: 'quote';
  quote: StockQuote;
  watchlist: string[];
  activeSymbol: string;
  activeGroup: string;
  groups: string[];
  positionsBySymbol: Record<string, { shares: number; avgCost: number }>;
}

interface LivePanelWatchlistMessage {
  type: 'watchlist';
  watchlist: string[];
  activeSymbol: string;
  activeGroup: string;
  groups: string[];
  positionsBySymbol: Record<string, { shares: number; avgCost: number }>;
}

interface LivePanelSelectSymbolMessage {
  type: 'selectSymbol';
  symbol: string;
}

interface LivePanelRemoveSymbolMessage {
  type: 'removeSymbol';
  symbol: string;
}

interface LivePanelAddCurrentSymbolMessage {
  type: 'addCurrentSymbol';
  symbol: string;
}

interface LivePanelSearchSymbolMessage {
  type: 'searchSymbol';
  symbol: string;
}

interface LivePanelMoveSymbolMessage {
  type: 'moveSymbol';
  symbol: string;
  direction: 'up' | 'down';
}

interface LivePanelCreateGroupMessage {
  type: 'createGroup';
}

interface LivePanelSwitchGroupMessage {
  type: 'switchGroup';
  group: string;
}

interface LivePanelRenameGroupMessage {
  type: 'renameGroup';
  from: string;
  to: string;
}

interface LivePanelDeleteGroupMessage {
  type: 'deleteGroup';
  group: string;
}

interface LivePanelAnalyzeGroupMessage {
  type: 'analyzeGroup';
  group?: string;
}

interface LivePanelSetPositionSharesMessage {
  type: 'setPositionShares';
  symbol: string;
  shares: number;
  avgCost?: number;
}

interface LivePanelConfigureRiskMessage {
  type: 'configureRisk';
  symbol: string;
}

interface LivePanelBacktestSymbolMessage {
  type: 'backtestSymbol';
  symbol: string;
}

interface LivePanelReadyMessage {
  type: 'ready';
}

type LivePanelInboundMessage =
  | LivePanelSelectSymbolMessage
  | LivePanelRemoveSymbolMessage
  | LivePanelAddCurrentSymbolMessage
  | LivePanelSearchSymbolMessage
  | LivePanelMoveSymbolMessage
  | LivePanelCreateGroupMessage
  | LivePanelSwitchGroupMessage
  | LivePanelRenameGroupMessage
  | LivePanelDeleteGroupMessage
  | LivePanelAnalyzeGroupMessage
  | LivePanelSetPositionSharesMessage
  | LivePanelConfigureRiskMessage
  | LivePanelBacktestSymbolMessage
  | LivePanelReadyMessage;

const NON_US_SUFFIXES = [
  '.HK', '.SS', '.SZ', '.SH', '.BJ', '.TW', '.TWO', '.KS', '.KQ', '.JP', '.L', '.PA', '.DE', '.SW', '.TO', '.V', '.AX', '.NZ',
];

const CHART_RANGE_CONFIGS: Record<ChartRangeKey, ChartRangeConfig> = {
  day: { range: '1d', interval: '5m', includePrePost: true },
  '5d': { range: '5d', interval: '30m', includePrePost: false },
  '1m': { range: '1mo', interval: '1d', includePrePost: false },
  '3m': { range: '3mo', interval: '1d', includePrePost: false },
  '1y': { range: '1y', interval: '1d', includePrePost: false },
  '3y': { range: '3y', interval: '1d', includePrePost: false },
};

function isLikelyUsTicker(symbol: string): boolean {
  const upper = symbol.toUpperCase();
  if (!/^[A-Z][A-Z0-9.-]{0,9}$/.test(upper)) {
    return false;
  }
  if (NON_US_SUFFIXES.some((suffix) => upper.endsWith(suffix))) {
    return false;
  }
  // US class-share tickers like BRK.B are valid; reject multi-letter market suffixes like .HK/.SS.
  if (/\.[A-Z]{2,}$/.test(upper)) {
    return false;
  }
  return true;
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return null;
  }
  return value;
}

function parseRiskBySymbol(value: unknown): Record<string, SymbolRiskConfig> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }

  const parsed: Record<string, SymbolRiskConfig> = {};
  for (const [rawSymbol, rawConfig] of Object.entries(value as Record<string, unknown>)) {
    const symbol = String(rawSymbol ?? '').trim().toUpperCase();
    if (!symbol || !isLikelyUsTicker(symbol) || !rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) {
      continue;
    }

    const obj = rawConfig as Record<string, unknown>;
    const takeProfitRaw = typeof obj.takeProfitPercent === 'number' ? obj.takeProfitPercent : null;
    const stopLossRaw = typeof obj.stopLossPercent === 'number' ? obj.stopLossPercent : null;
    if (takeProfitRaw === null || stopLossRaw === null) {
      continue;
    }

    const takeProfitPercent = Math.max(1, Math.min(200, takeProfitRaw));
    const stopLossPercent = Math.max(0.5, Math.min(95, stopLossRaw));
    parsed[symbol] = { takeProfitPercent, stopLossPercent };
  }

  return parsed;
}

function getSymbolRiskConfig(symbol: string): SymbolRiskConfig {
  const config = vscode.workspace.getConfiguration('stockTracker');
  const defaultTakeProfit = Math.max(1, Math.min(200, config.get<number>('defaultTakeProfitPercent', 10)));
  const defaultStopLoss = Math.max(0.5, Math.min(95, config.get<number>('defaultStopLossPercent', 5)));
  const riskBySymbol = parseRiskBySymbol(config.get<unknown>('riskBySymbol', {}));
  const normalized = symbol.trim().toUpperCase();
  return riskBySymbol[normalized] ?? { takeProfitPercent: defaultTakeProfit, stopLossPercent: defaultStopLoss };
}

async function setSymbolRiskConfig(symbol: string, takeProfitPercent: number, stopLossPercent: number): Promise<boolean> {
  const normalized = symbol.trim().toUpperCase();
  if (!normalized || !isLikelyUsTicker(normalized)) {
    return false;
  }
  if (!Number.isFinite(takeProfitPercent) || takeProfitPercent <= 0) {
    return false;
  }
  if (!Number.isFinite(stopLossPercent) || stopLossPercent <= 0 || stopLossPercent >= 100) {
    return false;
  }

  const config = vscode.workspace.getConfiguration('stockTracker');
  const riskBySymbol = parseRiskBySymbol(config.get<unknown>('riskBySymbol', {}));
  riskBySymbol[normalized] = {
    takeProfitPercent: Math.max(1, Math.min(200, takeProfitPercent)),
    stopLossPercent: Math.max(0.5, Math.min(95, stopLossPercent)),
  };
  await config.update('riskBySymbol', riskBySymbol, vscode.ConfigurationTarget.Global);
  return true;
}

function parsePriceAlertsBySymbol(value: unknown): Record<string, SymbolPriceAlertConfig> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }

  const parsed: Record<string, SymbolPriceAlertConfig> = {};
  for (const [rawSymbol, rawConfig] of Object.entries(value as Record<string, unknown>)) {
    const symbol = String(rawSymbol ?? '').trim().toUpperCase();
    if (!symbol || !isLikelyUsTicker(symbol)) {
      continue;
    }

    let above: number | null = null;
    let below: number | null = null;
    if (typeof rawConfig === 'number' && Number.isFinite(rawConfig) && rawConfig > 0) {
      above = rawConfig;
    } else if (rawConfig && typeof rawConfig === 'object' && !Array.isArray(rawConfig)) {
      const obj = rawConfig as Record<string, unknown>;
      if (typeof obj.above === 'number' && Number.isFinite(obj.above) && obj.above > 0) {
        above = obj.above;
      }
      if (typeof obj.below === 'number' && Number.isFinite(obj.below) && obj.below > 0) {
        below = obj.below;
      }
    }

    if (above !== null || below !== null) {
      parsed[symbol] = { above, below };
    }
  }

  return parsed;
}

function computeMovingAverage(closes: number[], window: number): number | null {
  if (closes.length < window) {
    return null;
  }
  const slice = closes.slice(closes.length - window);
  const sum = slice.reduce((acc, value) => acc + value, 0);
  return sum / window;
}

function computeRsi(closes: number[], period = 14): number | null {
  if (closes.length < period + 1) {
    return null;
  }

  let gainSum = 0;
  let lossSum = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const change = closes[i] - closes[i - 1];
    if (change >= 0) {
      gainSum += change;
    } else {
      lossSum += Math.abs(change);
    }
  }

  const avgGain = gainSum / period;
  const avgLoss = lossSum / period;
  if (avgLoss === 0) {
    return 100;
  }
  const rs = avgGain / avgLoss;
  return 100 - (100 / (1 + rs));
}

function computeDecisionSummary(params: {
  forwardPE: number | null;
  pegRatio: number | null;
  revenueGrowthYoY: number | null;
  epsGrowthYoY: number | null;
  debtToEquity: number | null;
  freeCashFlow: number | null;
  ma20: number | null;
  ma50: number | null;
  ma200: number | null;
  rsi14: number | null;
  earningsDaysLeft: number | null;
}) {
  let score = 50;
  const notes: string[] = [];

  if (params.forwardPE !== null) {
    if (params.forwardPE < 16) {
      score += 6;
      notes.push('Forward PE appears relatively attractive.');
    } else if (params.forwardPE > 30) {
      score -= 6;
      notes.push('Forward PE is elevated vs typical value zone.');
    }
  }

  if (params.pegRatio !== null) {
    if (params.pegRatio < 1) {
      score += 8;
      notes.push('PEG below 1 supports growth-at-reasonable-price.');
    } else if (params.pegRatio > 2) {
      score -= 8;
      notes.push('PEG above 2 suggests growth premium risk.');
    }
  }

  if (params.revenueGrowthYoY !== null) {
    if (params.revenueGrowthYoY > 0.1) {
      score += 8;
      notes.push('Revenue growth momentum is healthy.');
    } else if (params.revenueGrowthYoY < 0) {
      score -= 8;
      notes.push('Revenue is contracting year-over-year.');
    }
  }

  if (params.epsGrowthYoY !== null) {
    if (params.epsGrowthYoY > 0.1) {
      score += 10;
      notes.push('EPS growth trend is supportive.');
    } else if (params.epsGrowthYoY < 0) {
      score -= 10;
      notes.push('EPS trend is weakening year-over-year.');
    }
  }

  if (params.debtToEquity !== null) {
    if (params.debtToEquity < 100) {
      score += 6;
    } else if (params.debtToEquity > 200) {
      score -= 8;
      notes.push('Debt-to-equity is relatively high.');
    }
  }

  if (params.freeCashFlow !== null) {
    if (params.freeCashFlow > 0) {
      score += 8;
    } else {
      score -= 8;
      notes.push('Free cash flow is negative.');
    }
  }

  if (params.ma20 !== null && params.ma50 !== null && params.ma200 !== null) {
    if (params.ma20 > params.ma50 && params.ma50 > params.ma200) {
      score += 8;
      notes.push('Trend stack is bullish (MA20 > MA50 > MA200).');
    } else if (params.ma20 < params.ma50 && params.ma50 < params.ma200) {
      score -= 8;
      notes.push('Trend stack is bearish (MA20 < MA50 < MA200).');
    }
  }

  if (params.rsi14 !== null) {
    if (params.rsi14 < 35) {
      score += 4;
      notes.push('RSI indicates a potentially oversold zone.');
    } else if (params.rsi14 > 70) {
      score -= 6;
      notes.push('RSI indicates a potentially overbought zone.');
    }
  }

  if (params.earningsDaysLeft !== null && params.earningsDaysLeft >= 0 && params.earningsDaysLeft <= 7) {
    score -= 4;
    notes.push('Earnings event is near; volatility risk is higher.');
  }

  score = Math.max(0, Math.min(100, Math.round(score)));
  const signal: 'Buy Bias' | 'Neutral' | 'Reduce Risk' = score >= 67
    ? 'Buy Bias'
    : score <= 34
      ? 'Reduce Risk'
      : 'Neutral';

  return {
    score,
    signal,
    notes: notes.slice(0, 4),
  };
}

function computeSimplePlan(params: {
  symbol: string;
  price: number;
  ma20: number | null;
  rsi14: number | null;
  decisionScore: number;
  positionShares?: number;
  positionAvgCost?: number;
}) {
  const config = vscode.workspace.getConfiguration('stockTracker');
  const capital = Math.max(1000, config.get<number>('modelCapital', 10000));
  const riskPercent = Math.max(0.1, Math.min(5, config.get<number>('modelRiskPercent', 1)));
  const maxPositionPercent = Math.max(1, Math.min(100, config.get<number>('modelMaxPositionPercent', 20)));
  const sellPercent = Math.max(5, Math.min(100, config.get<number>('modelSellPercent', 30)));
  const riskConfig = getSymbolRiskConfig(params.symbol);
  const positionShares = params.positionShares !== undefined
    ? Math.max(0, Math.floor(params.positionShares))
    : Math.max(0, config.get<number>('positionShares', 0));
  const positionAvgCost = params.positionAvgCost !== undefined
    ? Math.max(0, params.positionAvgCost)
    : Math.max(0, config.get<number>('positionAvgCost', 0));

  const trendUp = params.ma20 !== null && params.price > params.ma20;
  const trendDown = params.ma20 !== null && params.price < params.ma20;
  const oversold = params.rsi14 !== null && params.rsi14 < 35;
  const overbought = params.rsi14 !== null && params.rsi14 > 70;

  let modelScore = 50;
  if (trendUp) {
    modelScore += 20;
  }
  if (trendDown) {
    modelScore -= 20;
  }
  if (oversold) {
    modelScore += 12;
  }
  if (overbought) {
    modelScore -= 12;
  }
  modelScore += (params.decisionScore - 50) * 0.3;
  modelScore = Math.max(0, Math.min(100, modelScore));

  const action: 'Buy' | 'Hold' | 'Sell' = modelScore >= 62
    ? 'Buy'
    : modelScore <= 38
      ? 'Sell'
      : 'Hold';

  const confidence = Math.round(Math.max(0, Math.min(100, Math.abs(modelScore - 50) * 2)));
  const suggestedBuyPrice = params.ma20 !== null
    ? Math.min(params.price, params.ma20 * 1.01)
    : params.price;
  const stopPriceByPct = params.price * (1 - riskConfig.stopLossPercent / 100);
  const stopPrice = positionAvgCost > 0
    ? positionAvgCost * (1 - riskConfig.stopLossPercent / 100)
    : (params.ma20 !== null ? Math.min(params.ma20, stopPriceByPct) : stopPriceByPct);
  const takeProfitPrice = positionAvgCost > 0
    ? positionAvgCost * (1 + riskConfig.takeProfitPercent / 100)
    : params.price * (1 + riskConfig.takeProfitPercent / 100);
  const riskPerShare = Math.max(0.01, params.price - stopPrice);
  const riskBudget = capital * (riskPercent / 100);
  const sharesByRisk = Math.floor(riskBudget / riskPerShare);
  const maxSharesByPosition = Math.floor((capital * (maxPositionPercent / 100)) / Math.max(params.price, 0.01));
  const currentPositionValue = positionShares * params.price;
  const currentPositionPercent = capital > 0 ? (currentPositionValue / capital) * 100 : 0;

  let targetPositionPercent = currentPositionPercent;
  if (action === 'Buy') {
    const confidenceTarget = Math.max(8, confidence * 0.35);
    targetPositionPercent = Math.min(maxPositionPercent, Math.max(currentPositionPercent, confidenceTarget));
  } else if (action === 'Sell') {
    targetPositionPercent = Math.max(0, currentPositionPercent - sellPercent);
  }

  const targetPositionValue = (capital * targetPositionPercent) / 100;
  const deltaValue = targetPositionValue - currentPositionValue;

  const suggestedBuyAmount = action === 'Buy' && deltaValue > 0 ? deltaValue : 0;
  const suggestedBuySharesByTarget = Math.floor(suggestedBuyAmount / Math.max(suggestedBuyPrice, 0.01));
  const suggestedBuySharesByRisk = Math.max(0, Math.min(sharesByRisk, maxSharesByPosition));
  const suggestedBuyShares = action === 'Buy'
    ? Math.max(0, Math.min(suggestedBuySharesByTarget, suggestedBuySharesByRisk))
    : 0;

  const suggestedSellAmount = action === 'Sell' && deltaValue < 0 ? Math.abs(deltaValue) : 0;
  const suggestedSellShares = action === 'Sell'
    ? Math.max(0, Math.min(positionShares, Math.floor(suggestedSellAmount / Math.max(params.price, 0.01))))
    : 0;
  const suggestedSellPercent = action === 'Sell'
    ? Math.max(0, Math.min(100, currentPositionValue > 0 ? Math.round((suggestedSellAmount / currentPositionValue) * 100) : sellPercent))
    : 0;

  let reason = 'Sideways setup; wait for clearer trend.';
  if (action === 'Buy') {
    reason = trendUp
      ? 'Price is above MA20 with positive momentum.'
      : 'Oversold bounce setup with controlled risk sizing.';
  } else if (action === 'Sell') {
    reason = trendDown
      ? 'Price is below MA20 and momentum is weakening.'
      : 'Overbought risk is elevated, consider trimming.';
  }

  return {
    action,
    confidence,
    reason,
    suggestedBuyShares,
    suggestedBuyAmount,
    suggestedBuyPrice,
    suggestedSellPercent,
    suggestedSellShares,
    suggestedSellAmount,
    suggestedSellPrice: params.price,
    suggestedTakeProfitPrice: takeProfitPrice,
    suggestedStopLossPrice: stopPrice,
    currentPositionShares: positionShares,
    currentPositionAvgCost: positionAvgCost,
    currentPositionPercent,
    targetPositionPercent,
  };
}

async function fetchStockData(symbol: string): Promise<StockQuote> {
  const fetchJson = (url: string) => fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      'Accept': 'application/json',
    },
  }).then((res) => {
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${res.statusText}`);
    }
    return res.json();
  });

  const extractPricePoints = (chartJson: any, classifySessions: boolean): PricePoint[] => {
    const historyResult = chartJson?.chart?.result?.[0];
    const tradingPeriod = historyResult?.meta?.currentTradingPeriod;

    const classifySession = (timestamp: number): 'pre' | 'regular' | 'post' => {
      if (!classifySessions || !tradingPeriod) {
        return 'regular';
      }

      const pre = tradingPeriod?.pre;
      const post = tradingPeriod?.post;
      if (pre && timestamp >= pre.start && timestamp <= pre.end) {
        return 'pre';
      }
      if (post && timestamp >= post.start && timestamp <= post.end) {
        return 'post';
      }
      return 'regular';
    };

    const historyTimestamps: number[] = historyResult?.timestamp ?? [];
    const historyCloses: Array<number | null> = historyResult?.indicators?.quote?.[0]?.close ?? [];
    return historyTimestamps.reduce<PricePoint[]>((points, timestamp, index) => {
      const close = historyCloses[index];
      if (typeof close === 'number' && Number.isFinite(close)) {
        points.push({ timestamp, close, session: classifySession(timestamp) });
      }
      return points;
    }, []);
  };

  const metaUrl = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?interval=1d&range=1d&includePrePost=true`;
  const chartRangeEntries = Object.entries(CHART_RANGE_CONFIGS) as Array<[ChartRangeKey, ChartRangeConfig]>;
  const historyTasks = chartRangeEntries.map(async ([key, cfg]) => {
    const rangeUrl = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?interval=${cfg.interval}&range=${cfg.range}&includePrePost=${cfg.includePrePost}`;
    const chartJson = await fetchJson(rangeUrl);
    return [key, extractPricePoints(chartJson, key === 'day')] as const;
  });

  const [json, summary, historyEntries]: [any, any, Array<readonly [ChartRangeKey, PricePoint[]]>] = await Promise.all([
    fetchJson(metaUrl),
    yahooFinance.quoteSummary(symbol, {
      modules: ['financialData', 'recommendationTrend', 'price', 'defaultKeyStatistics', 'calendarEvents'],
    }),
    Promise.all(historyTasks),
  ]);

  const meta = json?.chart?.result?.[0]?.meta;
  if (!meta) {
    throw new Error('Invalid API response');
  }

  const price = meta.regularMarketPrice ?? 0;
  const prevClose = meta.previousClose ?? meta.chartPreviousClose ?? price;
  const change = price - prevClose;
  const changePercent = prevClose !== 0 ? (change / prevClose) * 100 : 0;
  const financialData = (summary as any)?.financialData;
  const keyStats = (summary as any)?.defaultKeyStatistics;
  const trend = (summary as any)?.recommendationTrend?.trend?.[0];
  const summaryPrice = (summary as any)?.price;
  const historyByRange = Object.fromEntries(historyEntries) as Record<ChartRangeKey, PricePoint[]>;

  const forwardPE = toFiniteNumber(keyStats?.forwardPE);
  const pegRatio = toFiniteNumber(keyStats?.pegRatio);
  const revenueGrowthYoY = toFiniteNumber(financialData?.revenueGrowth);
  const epsGrowthYoY = toFiniteNumber(financialData?.earningsGrowth);
  const debtToEquity = toFiniteNumber(financialData?.debtToEquity);
  const freeCashFlow = toFiniteNumber(financialData?.freeCashflow);

  const dailyHistory = historyByRange['1y']?.length >= 200 ? historyByRange['1y'] : historyByRange['3y'];
  const dailyCloses = (dailyHistory ?? []).map((point) => point.close);
  const ma20 = computeMovingAverage(dailyCloses, 20);
  const ma50 = computeMovingAverage(dailyCloses, 50);
  const ma200 = computeMovingAverage(dailyCloses, 200);
  const rsi14 = computeRsi(dailyCloses, 14);

  const earningsRaw: unknown[] = (summary as any)?.calendarEvents?.earnings?.earningsDate ?? [];
  const parsedEarnings = earningsRaw
    .map((value) => {
      if (value instanceof Date) {
        return value;
      }
      if (typeof value === 'number') {
        // Yahoo may return epoch seconds.
        return new Date(value * 1000);
      }
      if (typeof value === 'string') {
        return new Date(value);
      }
      return undefined;
    })
    .filter((value): value is Date => Boolean(value) && !Number.isNaN(value!.getTime()))
    .sort((a, b) => a.getTime() - b.getTime());

  const now = new Date();
  const nextEarningsDate = parsedEarnings.find((date) => date.getTime() >= now.getTime()) ?? parsedEarnings[0];
  const earningsDate = nextEarningsDate ? nextEarningsDate.toISOString() : null;
  const earningsDaysLeft = nextEarningsDate
    ? Math.ceil((nextEarningsDate.getTime() - now.getTime()) / (24 * 60 * 60 * 1000))
    : null;

  const decision = computeDecisionSummary({
    forwardPE,
    pegRatio,
    revenueGrowthYoY,
    epsGrowthYoY,
    debtToEquity,
    freeCashFlow,
    ma20,
    ma50,
    ma200,
    rsi14,
    earningsDaysLeft,
  });
  const position = getPositionForSymbol(symbol);
  const simplePlan = computeSimplePlan({
    symbol,
    price,
    ma20,
    rsi14,
    decisionScore: decision.score,
    positionShares: position.shares,
    positionAvgCost: position.avgCost,
  });

  return {
    symbol: meta.symbol,
    price,
    previousClose: prevClose,
    change,
    changePercent,
    open: meta.regularMarketOpen ?? price,
    dayHigh: meta.regularMarketDayHigh ?? price,
    dayLow: meta.regularMarketDayLow ?? price,
    volume: meta.regularMarketVolume ?? 0,
    marketCap: 0,
    fiftyTwoWeekHigh: meta.fiftyTwoWeekHigh ?? 0,
    fiftyTwoWeekLow: meta.fiftyTwoWeekLow ?? 0,
    longName: meta.longName ?? meta.shortName ?? meta.symbol,
    marketState: summaryPrice?.marketState ?? meta.marketState ?? 'REGULAR',
    currency: meta.currency ?? 'USD',
    recommendationKey: financialData?.recommendationKey ?? 'n/a',
    recommendationMean: typeof financialData?.recommendationMean === 'number' ? financialData.recommendationMean : null,
    targetMeanPrice: typeof financialData?.targetMeanPrice === 'number' ? financialData.targetMeanPrice : null,
    forwardPE,
    pegRatio,
    revenueGrowthYoY,
    epsGrowthYoY,
    debtToEquity,
    freeCashFlow,
    ma20,
    ma50,
    ma200,
    rsi14,
    earningsDate,
    earningsDaysLeft,
    decisionScore: decision.score,
    decisionSignal: decision.signal,
    decisionNotes: decision.notes,
    simpleAction: simplePlan.action,
    simpleConfidence: simplePlan.confidence,
    simpleReason: simplePlan.reason,
    suggestedBuyShares: simplePlan.suggestedBuyShares,
    suggestedBuyAmount: simplePlan.suggestedBuyAmount,
    suggestedBuyPrice: simplePlan.suggestedBuyPrice,
    suggestedSellPercent: simplePlan.suggestedSellPercent,
    suggestedSellShares: simplePlan.suggestedSellShares,
    suggestedSellAmount: simplePlan.suggestedSellAmount,
    suggestedSellPrice: simplePlan.suggestedSellPrice,
    suggestedTakeProfitPrice: simplePlan.suggestedTakeProfitPrice,
    suggestedStopLossPrice: simplePlan.suggestedStopLossPrice,
    currentPositionShares: simplePlan.currentPositionShares,
    currentPositionAvgCost: simplePlan.currentPositionAvgCost,
    currentPositionPercent: simplePlan.currentPositionPercent,
    targetPositionPercent: simplePlan.targetPositionPercent,
    analystRatings: {
      strongBuy: trend?.strongBuy ?? 0,
      buy: trend?.buy ?? 0,
      hold: trend?.hold ?? 0,
      sell: trend?.sell ?? 0,
      strongSell: trend?.strongSell ?? 0,
    },
    historyByRange,
    timestamp: new Date(),
  } as StockQuote;
}

function formatVolume(vol: number): string {
  if (vol >= 1_000_000) {
    return (vol / 1_000_000).toFixed(2) + 'M';
  }
  if (vol >= 1_000) {
    return (vol / 1_000).toFixed(1) + 'K';
  }
  return vol.toString();
}

function formatRecommendationLabel(value: string): string {
  const normalized = value.trim().toLowerCase();
  const labels: Record<string, string> = {
    'strong_buy': 'Strong Buy',
    strongbuy: 'Strong Buy',
    buy: 'Buy',
    hold: 'Hold',
    neutral: 'Hold',
    underperform: 'Underperform',
    sell: 'Sell',
    'strong_sell': 'Strong Sell',
    strongsell: 'Strong Sell',
    'n/a': 'No Rating',
  };
  return labels[normalized] ?? value;
}

function parseWatchlistSymbols(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const deduped = new Set<string>();
  for (const raw of value) {
    const symbol = String(raw ?? '').trim().toUpperCase();
    if (!symbol || !isLikelyUsTicker(symbol)) {
      continue;
    }
    deduped.add(symbol);
  }
  return Array.from(deduped);
}

function normalizeGroupName(name: string): string {
  return name.trim();
}

function parseWatchlistGroups(value: unknown): Record<string, string[]> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }

  const parsed: Record<string, string[]> = {};
  for (const [rawGroupName, rawSymbols] of Object.entries(value as Record<string, unknown>)) {
    const groupName = normalizeGroupName(String(rawGroupName));
    if (!groupName) {
      continue;
    }
    const symbols = parseWatchlistSymbols(rawSymbols);
    parsed[groupName] = symbols;
  }
  return parsed;
}

function parsePositionsBySymbol(value: unknown): Record<string, { shares: number; avgCost: number }> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }

  const parsed: Record<string, { shares: number; avgCost: number }> = {};
  for (const [rawSymbol, rawPosition] of Object.entries(value as Record<string, unknown>)) {
    const symbol = String(rawSymbol ?? '').trim().toUpperCase();
    if (!symbol || !isLikelyUsTicker(symbol) || !rawPosition || typeof rawPosition !== 'object' || Array.isArray(rawPosition)) {
      continue;
    }

    const sharesRaw = (rawPosition as Record<string, unknown>).shares;
    const avgCostRaw = (rawPosition as Record<string, unknown>).avgCost;
    const shares = typeof sharesRaw === 'number' && Number.isFinite(sharesRaw) ? Math.max(0, Math.floor(sharesRaw)) : 0;
    const avgCost = typeof avgCostRaw === 'number' && Number.isFinite(avgCostRaw) ? Math.max(0, avgCostRaw) : 0;
    parsed[symbol] = { shares, avgCost };
  }

  return parsed;
}

function getPositionForSymbol(symbol: string): { shares: number; avgCost: number } {
  const normalized = symbol.trim().toUpperCase();
  const config = vscode.workspace.getConfiguration('stockTracker');
  const positionsBySymbol = parsePositionsBySymbol(config.get<unknown>('positionsBySymbol', {}));
  const bySymbol = positionsBySymbol[normalized];
  if (bySymbol) {
    return bySymbol;
  }

  const shares = Math.max(0, config.get<number>('positionShares', 0));
  const avgCost = Math.max(0, config.get<number>('positionAvgCost', 0));
  return { shares, avgCost };
}

async function setPositionForSymbol(symbol: string, shares: number, avgCost?: number): Promise<boolean> {
  const normalized = symbol.trim().toUpperCase();
  if (!normalized || !isLikelyUsTicker(normalized)) {
    return false;
  }
  if (!Number.isFinite(shares) || shares < 0) {
    return false;
  }
  if (avgCost !== undefined && (!Number.isFinite(avgCost) || avgCost < 0)) {
    return false;
  }

  const normalizedShares = Math.max(0, Math.floor(shares));
  const normalizedAvgCost = avgCost !== undefined ? Math.max(0, avgCost) : undefined;
  const config = vscode.workspace.getConfiguration('stockTracker');
  const positionsBySymbol = parsePositionsBySymbol(config.get<unknown>('positionsBySymbol', {}));
  const prev = positionsBySymbol[normalized] ?? { shares: 0, avgCost: 0 };
  positionsBySymbol[normalized] = {
    ...prev,
    shares: normalizedShares,
    avgCost: normalizedAvgCost ?? prev.avgCost,
  };

  await config.update('positionsBySymbol', positionsBySymbol, vscode.ConfigurationTarget.Global);
  if (normalized === activeSymbol) {
    await config.update('positionShares', normalizedShares, vscode.ConfigurationTarget.Global);
    if (normalizedAvgCost !== undefined) {
      await config.update('positionAvgCost', normalizedAvgCost, vscode.ConfigurationTarget.Global);
    }
  }
  return true;
}

function ensureWatchlistGroups(groups: Record<string, string[]>): Record<string, string[]> {
  const normalized = Object.entries(groups).reduce<Record<string, string[]>>((acc, [group, symbols]) => {
    const name = normalizeGroupName(group);
    if (!name) {
      return acc;
    }
    acc[name] = parseWatchlistSymbols(symbols);
    return acc;
  }, {});

  if (Object.keys(normalized).length === 0) {
    normalized[DEFAULT_WATCHLIST_GROUP] = [];
  }
  return normalized;
}

function setWatchlistState(groups: Record<string, string[]>, groupName?: string, preferredActiveSymbol?: string) {
  watchlistGroups = ensureWatchlistGroups(groups);

  const availableGroups = Object.keys(watchlistGroups);
  const preferredGroup = groupName && watchlistGroups[groupName] ? groupName : undefined;
  activeGroup = preferredGroup ?? (watchlistGroups[activeGroup] ? activeGroup : availableGroups[0]);
  watchlistSymbols = watchlistGroups[activeGroup] ?? [];

  if (watchlistSymbols.length > 0) {
    if (preferredActiveSymbol && watchlistSymbols.includes(preferredActiveSymbol)) {
      activeSymbol = preferredActiveSymbol;
    } else if (!watchlistSymbols.includes(activeSymbol)) {
      activeSymbol = watchlistSymbols[0];
    }
  } else {
    if (preferredActiveSymbol && isLikelyUsTicker(preferredActiveSymbol)) {
      activeSymbol = preferredActiveSymbol;
    } else if (!isLikelyUsTicker(activeSymbol)) {
      activeSymbol = 'GOOGL';
    }
  }

  activeSymbolIndex = watchlistSymbols.indexOf(activeSymbol);
}

function loadWatchlistFromConfig() {
  const config = vscode.workspace.getConfiguration('stockTracker');
  const configuredSymbol = String(config.get<string>('symbol', 'GOOGL')).trim().toUpperCase();
  const configuredGroup = normalizeGroupName(String(config.get<string>('activeGroup', DEFAULT_WATCHLIST_GROUP)));
  const parsedGroups = parseWatchlistGroups(config.get<unknown>('watchlistGroups', {}));
  const parsedWatchlist = parseWatchlistSymbols(config.get<unknown>('watchlist', ['GOOGL']));

  const groups = Object.keys(parsedGroups).length > 0
    ? parsedGroups
    : { [DEFAULT_WATCHLIST_GROUP]: parsedWatchlist.length > 0 ? parsedWatchlist : [] };

  setWatchlistState(groups, configuredGroup || DEFAULT_WATCHLIST_GROUP, configuredSymbol || undefined);
}

async function persistWatchlist(updateSymbol = true) {
  const config = vscode.workspace.getConfiguration('stockTracker');
  await config.update('watchlistGroups', watchlistGroups, vscode.ConfigurationTarget.Global);
  await config.update('activeGroup', activeGroup, vscode.ConfigurationTarget.Global);
  await config.update('watchlist', watchlistSymbols, vscode.ConfigurationTarget.Global);
  if (updateSymbol) {
    await config.update('symbol', activeSymbol, vscode.ConfigurationTarget.Global);
  }
}

function getGroupItems(): string[] {
  return Object.keys(watchlistGroups);
}

async function switchWatchlistGroup() {
  const picked = await vscode.window.showQuickPick(
    getGroupItems().map((group) => ({
      label: group,
      description: group === activeGroup ? 'Current group' : undefined,
    })),
    { title: 'Switch Watchlist Group' }
  );

  if (!picked || picked.label === activeGroup) {
    return;
  }

  setWatchlistState(watchlistGroups, picked.label);
  await persistWatchlist();
  syncLivePanelWatchlist();
  await refreshStock({ advanceAfterSuccess: false });
}

async function createWatchlistGroup() {
  const input = await vscode.window.showInputBox({
    title: 'Create Watchlist Group',
    prompt: 'Enter group name',
    placeHolder: 'e.g. AI, Dividend, China',
    validateInput: (value) => {
      const name = normalizeGroupName(value);
      if (!name) {
        return 'Please enter a group name';
      }
      if (watchlistGroups[name]) {
        return `${name} already exists`;
      }
      return undefined;
    },
  });

  if (!input) {
    return;
  }

  const name = normalizeGroupName(input);
  watchlistGroups[name] = [];
  setWatchlistState(watchlistGroups, name);
  await persistWatchlist();
  syncLivePanelWatchlist();
  vscode.window.showInformationMessage(`Watchlist group ${name} created.`);
}

async function renameWatchlistGroupByValue(from: string, to: string): Promise<boolean> {
  const currentName = normalizeGroupName(from);
  const nextName = normalizeGroupName(to);

  if (!currentName || !watchlistGroups[currentName]) {
    vscode.window.showWarningMessage('Group does not exist.');
    return false;
  }
  if (!nextName) {
    vscode.window.showWarningMessage('Please enter a group name.');
    return false;
  }
  if (nextName !== currentName && watchlistGroups[nextName]) {
    vscode.window.showWarningMessage(`${nextName} already exists.`);
    return false;
  }
  if (nextName === currentName) {
    return false;
  }

  const symbols = watchlistGroups[currentName] ?? [];
  delete watchlistGroups[currentName];
  watchlistGroups[nextName] = symbols;
  setWatchlistState(watchlistGroups, activeGroup === currentName ? nextName : activeGroup, activeSymbol);
  await persistWatchlist();
  syncLivePanelWatchlist();
  vscode.window.showInformationMessage(`Watchlist group renamed to ${nextName}.`);
  return true;
}

async function renameWatchlistGroup() {
  const picked = await vscode.window.showQuickPick(
    getGroupItems().map((group) => ({ label: group })),
    { title: 'Rename Watchlist Group' }
  );

  if (!picked) {
    return;
  }

  const nextNameInput = await vscode.window.showInputBox({
    title: 'Rename Watchlist Group',
    prompt: `Rename ${picked.label} to`,
    value: picked.label,
    validateInput: (value) => {
      const name = normalizeGroupName(value);
      if (!name) {
        return 'Please enter a group name';
      }
      if (name !== picked.label && watchlistGroups[name]) {
        return `${name} already exists`;
      }
      return undefined;
    },
  });

  if (!nextNameInput) {
    return;
  }

  const nextName = normalizeGroupName(nextNameInput);
  await renameWatchlistGroupByValue(picked.label, nextName);
}

async function searchSymbol() {
  const input = await vscode.window.showInputBox({
    title: 'Search Symbol',
    prompt: 'Enter a US stock ticker symbol (e.g. AAPL, TSLA, MSFT)',
    placeHolder: 'e.g. NVDA',
    validateInput: (value) => {
      const symbol = value.trim().toUpperCase();
      if (!symbol) {
        return 'Please enter a symbol';
      }
      if (!isLikelyUsTicker(symbol)) {
        return 'US ticker only (e.g. AAPL, MSFT, BRK.B)';
      }
      return undefined;
    },
  });

  if (!input) {
    return;
  }

  const symbol = input.trim().toUpperCase();
  try {
    const quote = await fetchStockData(symbol);
    showSearchResultPanel(quote);
  } catch {
    vscode.window.showErrorMessage(`Stock Tracker: Failed to load ${symbol}.`);
  }
}

async function deleteWatchlistGroup() {
  const groups = getGroupItems();
  if (groups.length <= 1) {
    vscode.window.showWarningMessage('At least one watchlist group is required.');
    return;
  }

  const picked = await vscode.window.showQuickPick(
    groups.map((group) => ({
      label: group,
      description: group === activeGroup ? 'Current group' : undefined,
    })),
    { title: 'Delete Watchlist Group' }
  );

  if (!picked) {
    return;
  }

  const answer = await vscode.window.showWarningMessage(
    `Delete watchlist group ${picked.label}?`,
    { modal: true },
    'Delete'
  );
  if (answer !== 'Delete') {
    return;
  }

  await deleteWatchlistGroupByValue(picked.label);
}

async function deleteWatchlistGroupByValue(groupName: string): Promise<boolean> {
  const target = normalizeGroupName(groupName);
  const groups = getGroupItems();
  if (groups.length <= 1) {
    vscode.window.showWarningMessage('At least one watchlist group is required.');
    return false;
  }
  if (!target || !watchlistGroups[target]) {
    return false;
  }

  delete watchlistGroups[target];
  const fallbackGroup = getGroupItems()[0] ?? DEFAULT_WATCHLIST_GROUP;
  setWatchlistState(watchlistGroups, activeGroup === target ? fallbackGroup : activeGroup, activeSymbol);
  await persistWatchlist();
  syncLivePanelWatchlist();
  if (activeGroup === fallbackGroup || livePanel?.visible) {
    await refreshStock({ advanceAfterSuccess: false });
  }
  return true;
}

function showWatchlistGroups() {
  const groups = getGroupItems()
    .map((group) => `${group}${group === activeGroup ? ' (active)' : ''}`)
    .join(', ');
  vscode.window.showInformationMessage(`Watchlist groups: ${groups}`);
}

function moveToNextWatchlistSymbol() {
  if (watchlistSymbols.length <= 1) {
    return;
  }
  activeSymbolIndex = (activeSymbolIndex + 1) % watchlistSymbols.length;
  activeSymbol = watchlistSymbols[activeSymbolIndex];
}

function updateStatusBar(quote: StockQuote) {
  const arrow = quote.change >= 0 ? '^' : 'v';
  const sign = quote.change >= 0 ? '+' : '';
  const color = quote.change >= 0
    ? new vscode.ThemeColor('charts.green')
    : new vscode.ThemeColor('charts.red');
  const modelBadge = quote.simpleAction === 'Buy'
    ? `B${quote.simpleConfidence}%`
    : quote.simpleAction === 'Sell'
      ? `S${quote.simpleConfidence}%`
      : `H${quote.simpleConfidence}%`;

  const watchlistTip = watchlistSymbols.length > 1
    ? ` | ${activeSymbolIndex + 1}/${watchlistSymbols.length}`
    : '';
  const groupTip = activeGroup ? ` | ${activeGroup}` : '';
  statusBarItem.text = `$(graph) ${quote.symbol} $${quote.price.toFixed(2)} ${arrow}${sign}${quote.changePercent.toFixed(2)}% | ${modelBadge}${groupTip}${watchlistTip}`;
  statusBarItem.color = color;
  statusBarItem.tooltip = new vscode.MarkdownString(
    `**${quote.longName}** (${quote.symbol})\n\n` +
    `| | |\n|---|---|\n` +
    `| Price | **$${quote.price.toFixed(2)}** |\n` +
    `| Change | ${sign}$${quote.change.toFixed(2)} (${sign}${quote.changePercent.toFixed(2)}%) |\n` +
    `| Rating | ${formatRecommendationLabel(quote.recommendationKey)}${quote.recommendationMean !== null ? ` (${quote.recommendationMean.toFixed(2)})` : ''} |\n` +
    `| Model | ${quote.simpleAction} (${quote.simpleConfidence}%) |\n` +
    `| Position | Now ${quote.currentPositionPercent.toFixed(1)}% -> Target ${quote.targetPositionPercent.toFixed(1)}% |\n` +
    `| Buy Plan | $${quote.suggestedBuyAmount.toFixed(0)} @ $${quote.suggestedBuyPrice.toFixed(2)} (${quote.suggestedBuyShares} sh) |\n` +
    `| Sell Plan | $${quote.suggestedSellAmount.toFixed(0)} @ $${quote.suggestedSellPrice.toFixed(2)} (${quote.suggestedSellShares} sh) |\n` +
    `| TP/SL | TP $${quote.suggestedTakeProfitPrice.toFixed(2)} / SL $${quote.suggestedStopLossPrice.toFixed(2)} |\n` +
    `| Target | ${quote.targetMeanPrice !== null ? `$${quote.targetMeanPrice.toFixed(2)}` : '--'} |\n` +
    `| Open | $${quote.open.toFixed(2)} |\n` +
    `| Day High | $${quote.dayHigh.toFixed(2)} |\n` +
    `| Day Low | $${quote.dayLow.toFixed(2)} |\n` +
    `| Volume | ${formatVolume(quote.volume)} |\n` +
    `| 52W High | $${quote.fiftyTwoWeekHigh.toFixed(2)} |\n` +
    `| 52W Low | $${quote.fiftyTwoWeekLow.toFixed(2)} |\n\n` +
    `*Market: ${quote.marketState} | Updated: ${quote.timestamp.toLocaleTimeString()}*\n` +
    `*Watchlist Group: ${activeGroup}*\n` +
    `*Watchlist: ${watchlistSymbols.join(', ')}*\n\n` +
    `Click to show detail panel`
  );
  statusBarItem.tooltip.isTrusted = true;
}

function evaluateQuoteAlerts(quote: StockQuote) {
  const config = vscode.workspace.getConfiguration('stockTracker');
  if (!config.get<boolean>('alertsEnabled', true)) {
    return;
  }

  const priceAlerts = parsePriceAlertsBySymbol(config.get<unknown>('priceAlertsBySymbol', {}));
  const rule = priceAlerts[quote.symbol];
  if (rule?.above !== null && rule?.above !== undefined) {
    const key = `${quote.symbol}:above:${rule.above.toFixed(4)}`;
    if (quote.price >= rule.above && !triggeredPriceAlertKeys.has(key)) {
      triggeredPriceAlertKeys.add(key);
      vscode.window.showWarningMessage(
        `Stock Tracker alert: ${quote.symbol} reached $${quote.price.toFixed(2)} (>= $${rule.above.toFixed(2)}).`
      );
    }
  }
  if (rule?.below !== null && rule?.below !== undefined) {
    const key = `${quote.symbol}:below:${rule.below.toFixed(4)}`;
    if (quote.price <= rule.below && !triggeredPriceAlertKeys.has(key)) {
      triggeredPriceAlertKeys.add(key);
      vscode.window.showWarningMessage(
        `Stock Tracker alert: ${quote.symbol} reached $${quote.price.toFixed(2)} (<= $${rule.below.toFixed(2)}).`
      );
    }
  }

  if (!config.get<boolean>('signalAlertsEnabled', true)) {
    return;
  }

  const prevSignal = lastSignalBySymbol.get(quote.symbol);
  if (prevSignal && prevSignal !== quote.decisionSignal) {
    vscode.window.showInformationMessage(
      `Stock Tracker signal: ${quote.symbol} changed from ${prevSignal} to ${quote.decisionSignal}.`
    );
  }
  lastSignalBySymbol.set(quote.symbol, quote.decisionSignal);
}

async function refreshStock(options?: { advanceAfterSuccess?: boolean }) {
  if (watchlistSymbols.length === 0) {
    statusBarItem.text = `$(graph) ${activeGroup} (empty)`;
    statusBarItem.color = undefined;
    statusBarItem.tooltip = `Current watchlist group \"${activeGroup}\" is empty. Add symbols to start tracking.`;
    if (livePanel && livePanel.visible) {
      syncLivePanelWatchlist();
    }
    return;
  }

  if (isLoading) {
    return;
  }
  isLoading = true;
  const advanceAfterSuccess = options?.advanceAfterSuccess ?? true;

  statusBarItem.text = `$(loading~spin) ${activeSymbol} loading...`;
  statusBarItem.color = undefined;

  try {
    const quote = await fetchStockData(activeSymbol);
    lastQuote = quote;
    updateStatusBar(quote);
    evaluateQuoteAlerts(quote);
    // Keep an open live panel in sync immediately instead of waiting for the next poll tick.
    if (livePanel && livePanel.visible) {
      if (livePanelSymbol === quote.symbol) {
        livePanel.webview.postMessage(toLivePanelQuoteMessage(quote));
      } else {
        syncLivePanelWatchlist();
      }
    }
    if (advanceAfterSuccess) {
      moveToNextWatchlistSymbol();
      syncLivePanelWatchlist();
    }
  } catch (err) {
    statusBarItem.text = `$(graph) ${activeSymbol} network error`;
    statusBarItem.color = undefined;
    statusBarItem.tooltip = `Failed to fetch quote. Check network or proxy settings.\nError: ${err}`;
    if (livePanel && livePanel.visible && livePanelSymbol === activeSymbol) {
      livePanel.webview.postMessage({ type: 'error' });
    }
    vscode.window.showErrorMessage('Stock Tracker: Failed to fetch quote. Check network or proxy settings.', 'Retry').then(sel => {
      if (sel === 'Retry') { refreshStock(); }
    });
  } finally {
    isLoading = false;
  }
}

function scheduleRefresh() {
  if (refreshTimer) {
    clearInterval(refreshTimer);
  }
  const config = vscode.workspace.getConfiguration('stockTracker');
  const interval = Math.max(10, config.get<number>('refreshInterval', 60)) * 1000;
  refreshTimer = setInterval(refreshStock, interval);
}

function getLivePanelPositionsSnapshot(): Record<string, { shares: number; avgCost: number }> {
  const config = vscode.workspace.getConfiguration('stockTracker');
  const positionsBySymbol = parsePositionsBySymbol(config.get<unknown>('positionsBySymbol', {}));
  const snapshot: Record<string, { shares: number; avgCost: number }> = {};
  for (const symbol of watchlistSymbols) {
    const normalized = symbol.trim().toUpperCase();
    snapshot[normalized] = positionsBySymbol[normalized] ?? { shares: 0, avgCost: 0 };
  }
  return snapshot;
}

function toLivePanelQuoteMessage(quote: StockQuote): LivePanelQuoteMessage {
  return {
    type: 'quote',
    quote,
    watchlist: [...watchlistSymbols],
    activeSymbol,
    activeGroup,
    groups: getGroupItems(),
    positionsBySymbol: getLivePanelPositionsSnapshot(),
  };
}

function toLivePanelWatchlistMessage(): LivePanelWatchlistMessage {
  return {
    type: 'watchlist',
    watchlist: [...watchlistSymbols],
    activeSymbol,
    activeGroup,
    groups: getGroupItems(),
    positionsBySymbol: getLivePanelPositionsSnapshot(),
  };
}

function syncLivePanelWatchlist() {
  if (!livePanel) {
    return;
  }
  livePanel.webview.postMessage(toLivePanelWatchlistMessage());
}

async function addWatchlistSymbolByValue(symbol: string): Promise<boolean> {
  const normalized = symbol.trim().toUpperCase();
  if (!normalized || !isLikelyUsTicker(normalized)) {
    vscode.window.showErrorMessage('US ticker only (e.g. AAPL, MSFT, BRK.B).');
    return false;
  }
  if (watchlistSymbols.includes(normalized)) {
    vscode.window.showInformationMessage(`${normalized} is already in watchlist.`);
    return false;
  }

  watchlistSymbols.push(normalized);
  watchlistGroups[activeGroup] = [...watchlistSymbols];
  await persistWatchlist(false);
  syncLivePanelWatchlist();
  return true;
}

async function updateWatchlistOrder(nextSymbols: string[], preferredActiveSymbol = activeSymbol) {
  watchlistGroups[activeGroup] = [...nextSymbols];
  setWatchlistState(watchlistGroups, activeGroup, preferredActiveSymbol);
  await persistWatchlist(false);
  syncLivePanelWatchlist();
  if (lastQuote) {
    updateStatusBar(lastQuote);
  }
}

async function moveWatchlistSymbolByValue(symbol: string, direction: 'up' | 'down'): Promise<boolean> {
  const normalized = symbol.trim().toUpperCase();
  const currentIndex = watchlistSymbols.indexOf(normalized);
  if (currentIndex < 0) {
    return false;
  }

  const targetIndex = direction === 'up' ? currentIndex - 1 : currentIndex + 1;
  if (targetIndex < 0 || targetIndex >= watchlistSymbols.length) {
    return false;
  }

  const reordered = [...watchlistSymbols];
  [reordered[currentIndex], reordered[targetIndex]] = [reordered[targetIndex], reordered[currentIndex]];
  await updateWatchlistOrder(reordered);
  return true;
}

async function removeWatchlistSymbolByValue(symbol: string): Promise<boolean> {
  const normalized = symbol.trim().toUpperCase();
  if (!watchlistSymbols.includes(normalized)) {
    
    return false;
  }

  const removingActive = normalized === activeSymbol;
  const nextWatchlist = watchlistSymbols.filter((item) => item !== normalized);
  watchlistGroups[activeGroup] = nextWatchlist;
  setWatchlistState(watchlistGroups, activeGroup);
  await persistWatchlist();

  if (removingActive) {
    await refreshStock({ advanceAfterSuccess: false });
  } else {
    syncLivePanelWatchlist();
  }
  return true;
}

async function handleLivePanelSymbolSelection(symbol: string) {
  const nextSymbol = symbol.trim().toUpperCase();
  if (!nextSymbol || !isLikelyUsTicker(nextSymbol)) {
    return;
  }

  try {
    const quote = await fetchStockData(nextSymbol);
    activeSymbol = nextSymbol;
    activeSymbolIndex = Math.max(0, watchlistSymbols.indexOf(activeSymbol));
    lastQuote = quote;

    if (livePanel) {
      livePanel.title = `${quote.symbol} - ${quote.longName}`;
      livePanelSymbol = quote.symbol;
      livePanel.webview.postMessage(toLivePanelQuoteMessage(quote));
    }

    updateStatusBar(quote);
    await persistWatchlist();
  } catch {
    vscode.window.showErrorMessage(`Stock Tracker: Failed to load ${nextSymbol}.`);
  }
}

async function handleLivePanelRemoveSymbol(symbol: string) {
  if (await removeWatchlistSymbolByValue(symbol)) {
    vscode.window.showInformationMessage(`${symbol.trim().toUpperCase()} removed from watchlist.`);
  }
}

async function handleLivePanelAddCurrentSymbol(symbol: string) {
  const normalized = symbol.trim().toUpperCase();
  if (!normalized) {
    return;
  }
  if (await addWatchlistSymbolByValue(normalized)) {
    vscode.window.showInformationMessage(`${normalized} added to watchlist.`);
  }
}

async function handleLivePanelMoveSymbol(symbol: string, direction: 'up' | 'down') {
  await moveWatchlistSymbolByValue(symbol, direction);
}

async function handleLivePanelCreateGroup() {
  await createWatchlistGroup();
  await refreshStock({ advanceAfterSuccess: false });
}

async function handleLivePanelSwitchGroup(group: string) {
  const nextGroup = group.trim();
  if (!nextGroup || !watchlistGroups[nextGroup] || nextGroup === activeGroup) {
    return;
  }
  setWatchlistState(watchlistGroups, nextGroup);
  await persistWatchlist();
  syncLivePanelWatchlist();
  await refreshStock({ advanceAfterSuccess: false });
}

async function handleLivePanelRenameGroup(from: string, to: string) {
  if (await renameWatchlistGroupByValue(from, to)) {
    await refreshStock({ advanceAfterSuccess: false });
  }
}

async function handleLivePanelDeleteGroup(group: string) {
  await deleteWatchlistGroupByValue(group);
}

async function handleLivePanelSetPositionShares(symbol: string, shares: number, avgCost?: number) {
  const updated = await setPositionForSymbol(symbol, shares, avgCost);
  if (!updated) {
    vscode.window.showWarningMessage('Invalid position value.');
    return;
  }

  const normalized = symbol.trim().toUpperCase();
  if (normalized === activeSymbol) {
    await refreshStock({ advanceAfterSuccess: false });
    return;
  }

  if (livePanel && livePanelSymbol === normalized) {
    await handleLivePanelSymbolSelection(normalized);
  }
}

function getActionPriority(action: 'Buy' | 'Hold' | 'Sell'): number {
  if (action === 'Sell') {
    return 0;
  }
  if (action === 'Buy') {
    return 1;
  }
  return 2;
}

function escapeMarkdownCell(value: string): string {
  return value.replace(/\|/g, '\\|');
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function analyzeWatchlistGroupDecisions(forcedGroup?: string) {
  const groups = getGroupItems();
  if (groups.length === 0) {
    vscode.window.showInformationMessage('No watchlist groups found.');
    return;
  }

  let targetGroup = normalizeGroupName(forcedGroup ?? '');
  if (!targetGroup || !watchlistGroups[targetGroup]) {
    const picked = await vscode.window.showQuickPick(
      groups.map((group) => ({
        label: group,
        description: group === activeGroup ? 'Current group' : undefined,
      })),
      {
        title: 'Analyze Group Decisions',
        placeHolder: 'Choose a watchlist group to analyze',
      }
    );

    if (!picked) {
      return;
    }
    targetGroup = picked.label;
  }

  const symbols = watchlistGroups[targetGroup] ?? [];
  if (symbols.length === 0) {
    vscode.window.showInformationMessage(`Group ${targetGroup} has no symbols.`);
    return;
  }

  const result = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `Analyzing ${targetGroup} (${symbols.length} symbols)...`,
      cancellable: false,
    },
    async (progress) => {
      const quotes: StockQuote[] = [];
      const failed: string[] = [];

      for (let i = 0; i < symbols.length; i++) {
        const symbol = symbols[i];
        progress.report({ message: `${i + 1}/${symbols.length} ${symbol}` });
        try {
          quotes.push(await fetchStockData(symbol));
        } catch {
          failed.push(symbol);
        }
      }

      return { quotes, failed };
    }
  );

  if (result.quotes.length === 0) {
    vscode.window.showErrorMessage(`Failed to analyze ${targetGroup}. Please check network and try again.`);
    return;
  }

  const sorted = [...result.quotes].sort((a, b) => {
    const actionCmp = getActionPriority(a.simpleAction) - getActionPriority(b.simpleAction);
    if (actionCmp !== 0) {
      return actionCmp;
    }
    return b.simpleConfidence - a.simpleConfidence;
  });

  const buyCount = sorted.filter((q) => q.simpleAction === 'Buy').length;
  const sellCount = sorted.filter((q) => q.simpleAction === 'Sell').length;
  const holdCount = sorted.length - buyCount - sellCount;

  const simulationCapital = 10000;
  const existingPositionValue = sorted.reduce(
    (sum, q) => sum + Math.max(0, q.currentPositionShares) * Math.max(0, q.price),
    0
  );
  const simulationBudget = Math.max(0, simulationCapital - existingPositionValue);
  const buyCandidates = sorted.filter((q) => q.simpleAction === 'Buy' && q.price > 0 && q.suggestedBuyShares > 0);
  const simulationBySymbol = new Map<string, { shares: number; cost: number }>();
  let simulatedInvested = 0;

  if (buyCandidates.length > 0) {
    const totalWeight = buyCandidates.reduce((sum, q) => sum + Math.max(1, q.simpleConfidence), 0);

    for (const q of buyCandidates) {
      const weight = Math.max(1, q.simpleConfidence);
      const targetBudget = (simulationBudget * weight) / Math.max(totalWeight, 1);
      const sharesByBudget = Math.max(0, Math.floor(targetBudget / q.price));
      const shares = Math.max(0, Math.min(q.suggestedBuyShares, sharesByBudget));
      const cost = shares * q.price;
      simulationBySymbol.set(q.symbol, { shares, cost });
      simulatedInvested += cost;
    }

    let cashLeft = Math.max(0, simulationBudget - simulatedInvested);
    const rankedBuys = [...buyCandidates].sort((a, b) => b.simpleConfidence - a.simpleConfidence);

    while (cashLeft > 0.01) {
      let boughtThisRound = false;
      for (const q of rankedBuys) {
        if (q.price <= 0 || cashLeft + 1e-6 < q.price) {
          continue;
        }
        const prev = simulationBySymbol.get(q.symbol) ?? { shares: 0, cost: 0 };
        if (prev.shares >= q.suggestedBuyShares) {
          continue;
        }
        const next = { shares: prev.shares + 1, cost: prev.cost + q.price };
        simulationBySymbol.set(q.symbol, next);
        simulatedInvested += q.price;
        cashLeft -= q.price;
        boughtThisRound = true;
      }
      if (!boughtThisRound) {
        break;
      }
    }
  }

  const simulatedCashLeft = Math.max(0, simulationBudget - simulatedInvested);

  const operationItemsHtml = sorted.map((q) => {
    if (q.simpleAction === 'Buy') {
      const simulated = simulationBySymbol.get(q.symbol);
      const simulatedShares = simulated?.shares ?? 0;
      const simulatedCost = simulated?.cost ?? 0;
      return `<li><strong>${escapeHtml(q.symbol)}:</strong> BUY ${simulatedShares} sh (~$${simulatedCost.toFixed(2)}), model add target ${q.suggestedBuyShares} sh near $${q.suggestedBuyPrice.toFixed(2)}.</li>`;
    }
    if (q.simpleAction === 'Sell') {
      return `<li><strong>${escapeHtml(q.symbol)}:</strong> SELL ${q.suggestedSellShares} sh (~$${q.suggestedSellAmount.toFixed(2)}), reference reduce ${q.suggestedSellPercent}%.</li>`;
    }
    return `<li><strong>${escapeHtml(q.symbol)}:</strong> HOLD and monitor trend/volume for confirmation.</li>`;
  }).join('');

  const simulatedBuyRowsHtml = sorted
    .filter((q) => q.simpleAction === 'Buy')
    .map((q) => {
      const simulated = simulationBySymbol.get(q.symbol) ?? { shares: 0, cost: 0 };
      return `<tr>
        <td>${escapeHtml(q.symbol)}</td>
        <td>${q.currentPositionShares} @ $${q.currentPositionAvgCost.toFixed(2)}</td>
        <td>${q.suggestedBuyShares}</td>
        <td>${simulated.shares}</td>
        <td>$${simulated.cost.toFixed(2)}</td>
        <td>$${q.price.toFixed(2)}</td>
        <td>${q.simpleConfidence}%</td>
      </tr>`;
    })
    .join('');

  const rowsHtml = sorted.map((q) => {
    const sign = q.changePercent >= 0 ? '+' : '';
    const position = `${q.currentPositionShares} sh @ $${q.currentPositionAvgCost.toFixed(2)} | ${q.currentPositionPercent.toFixed(1)}% -> ${q.targetPositionPercent.toFixed(1)}%`;
    const nextStep = q.simpleAction === 'Sell'
      ? `Trim ${q.suggestedSellShares} sh near $${q.suggestedSellPrice.toFixed(2)}`
      : q.simpleAction === 'Buy'
        ? `Add ${q.suggestedBuyShares} sh near $${q.suggestedBuyPrice.toFixed(2)}`
        : 'No size change';
    const actionClass = q.simpleAction === 'Sell' ? 'sell' : (q.simpleAction === 'Buy' ? 'buy' : 'hold');
    const simulated = simulationBySymbol.get(q.symbol);
    const simulatedText = q.simpleAction === 'Buy'
      ? `${simulated?.shares ?? 0} sh / $${(simulated?.cost ?? 0).toFixed(2)}`
      : '-';
    return `<tr>
      <td>${escapeHtml(q.symbol)}</td>
      <td><span class="pill ${actionClass}">${escapeHtml(q.simpleAction)}</span></td>
      <td>${q.simpleConfidence}%</td>
      <td>${escapeHtml(`${q.decisionSignal} (${q.decisionScore})`)}</td>
      <td>$${q.price.toFixed(2)}</td>
      <td>${escapeHtml(`${sign}${q.changePercent.toFixed(2)}%`)}</td>
      <td>${escapeHtml(position)}</td>
      <td>${escapeHtml(simulatedText)}</td>
      <td>${escapeHtml(nextStep)}</td>
      <td>${escapeHtml(q.simpleReason)}</td>
    </tr>`;
  }).join('');

  const failedHtml = result.failed.length > 0
    ? `<div class="warn">Failed symbols: ${escapeHtml(result.failed.join(', '))}</div>`
    : '';

  const reportHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Group Decision Report</title>
  <style>
    body { margin: 0; padding: 20px; background: #0b1020; color: #e5e7eb; font-family: 'Segoe UI', sans-serif; }
    .wrap { max-width: 1180px; margin: 0 auto; display: grid; gap: 14px; }
    .card { background: #121a2b; border: 1px solid #243049; border-radius: 12px; padding: 14px; }
    h1 { margin: 0 0 8px; font-size: 22px; }
    .meta { display: flex; flex-wrap: wrap; gap: 10px; color: #9ca3af; font-size: 13px; }
    .warn { margin-top: 8px; color: #fca5a5; }
    .summary { font-size: 14px; line-height: 1.6; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; padding: 8px; border-bottom: 1px solid #25324e; vertical-align: top; }
    th { color: #93c5fd; font-weight: 600; }
    .pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 700; }
    .pill.buy { background: #133327; color: #86efac; border: 1px solid #166534; }
    .pill.sell { background: #3f1d2e; color: #fca5a5; border: 1px solid #7f1d1d; }
    .pill.hold { background: #3a300f; color: #fde68a; border: 1px solid #92400e; }
    ul { margin: 8px 0 0 20px; display: grid; gap: 6px; }
    .note { color: #94a3b8; font-size: 12px; margin-top: 8px; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <h1>Stock Tracker Group Decision Report</h1>
      <div class="meta">
        <span>Group: ${escapeHtml(targetGroup)}</span>
        <span>Generated: ${escapeHtml(new Date().toLocaleString())}</span>
        <span>Summary: Buy ${buyCount} | Hold ${holdCount} | Sell ${sellCount}</span>
        <span>Simulation Capital: $${simulationCapital.toFixed(2)}</span>
        <span>Existing Position Value: $${existingPositionValue.toFixed(2)}</span>
        <span>Available to Deploy: $${simulationBudget.toFixed(2)}</span>
        <span>Invested: $${simulatedInvested.toFixed(2)}</span>
        <span>Cash Left: $${simulatedCashLeft.toFixed(2)}</span>
      </div>
      ${failedHtml}
    </div>
    <div class="card summary">
      <strong>Quick Take:</strong>
      <div>Prioritize <span class="pill sell">Sell</span>, then <span class="pill buy">Buy</span>, and keep <span class="pill hold">Hold</span> positions monitored.</div>
      <ul>${operationItemsHtml}</ul>
    </div>
    <div class="card">
      <h3 style="margin:0 0 8px; font-size:16px;">$10,000 Buy Simulation by Group</h3>
      ${simulatedBuyRowsHtml
        ? `<table>
            <thead>
              <tr>
                <th>Symbol</th>
                <th>Current Holding</th>
                <th>Model Add (sh)</th>
                <th>Simulated Shares</th>
                <th>Simulated Cost</th>
                <th>Last Price</th>
                <th>Confidence</th>
              </tr>
            </thead>
            <tbody>${simulatedBuyRowsHtml}</tbody>
          </table>`
        : '<div style="color:#9ca3af;">No Buy signals in this group, so no simulated purchases were made.</div>'}
    </div>
    <div class="card">
      <table>
        <thead>
          <tr>
            <th>Symbol</th>
            <th>Action</th>
            <th>Confidence</th>
            <th>Decision</th>
            <th>Price</th>
            <th>Change</th>
            <th>Position</th>
            <th>Sim Buy (10000)</th>
            <th>Next Step</th>
            <th>Reason</th>
          </tr>
        </thead>
        <tbody>
          ${rowsHtml}
        </tbody>
      </table>
      <div class="note">Decisions are model-based references and not financial advice.</div>
    </div>
  </div>
</body>
</html>`;

  const reportPanel = vscode.window.createWebviewPanel(
    'stockTrackerGroupDecisionReport',
    `Decision Report - ${targetGroup}`,
    vscode.ViewColumn.One,
    { enableScripts: false }
  );
  reportPanel.webview.html = reportHtml;

  vscode.window.showInformationMessage(`Analysis complete: Buy ${buyCount}, Hold ${holdCount}, Sell ${sellCount}.`);
}

function restartLivePanelPolling() {
  if (livePanelTimer) {
    clearInterval(livePanelTimer);
  }
  if (!livePanel || !livePanelSymbol) {
    livePanelTimer = undefined;
    return;
  }

  const config = vscode.workspace.getConfiguration('stockTracker');
  const interval = Math.max(10, config.get<number>('refreshInterval', 60)) * 1000;

  livePanelTimer = setInterval(async () => {
    if (!livePanel || !livePanel.visible || !livePanelSymbol) { return; }
    try {
      const quote = await fetchStockData(livePanelSymbol);
      livePanel.webview.postMessage(toLivePanelQuoteMessage(quote));
    } catch {
      livePanel.webview.postMessage({ type: 'error' });
    }
  }, interval);
}

function createOrReuseLivePanel(
  symbol: string,
  initialQuote: StockQuote | undefined,
  title: string
): vscode.WebviewPanel {
  livePanelSymbol = symbol;

  if (!livePanel) {
    livePanel = vscode.window.createWebviewPanel(
      'stockTrackerLive',
      title,
      vscode.ViewColumn.One,
      { enableScripts: true }
    );

    livePanel.onDidDispose(() => {
      if (livePanelTimer) {
        clearInterval(livePanelTimer);
      }
      livePanelTimer = undefined;
      livePanelSymbol = undefined;
      pendingLivePanelQuote = undefined;
      livePanel = undefined;
    });

    livePanel.webview.onDidReceiveMessage(async (message: LivePanelInboundMessage) => {
      if (!message || typeof message.type !== 'string') {
        return;
      }

      if (message.type === 'ready') {
        syncLivePanelWatchlist();
        const symbolToLoad = livePanelSymbol;

        if (pendingLivePanelQuote && symbolToLoad === pendingLivePanelQuote.symbol) {
          livePanel?.webview.postMessage(toLivePanelQuoteMessage(pendingLivePanelQuote));
          pendingLivePanelQuote = undefined;
          return;
        }

        pendingLivePanelQuote = undefined;

        if (symbolToLoad) {
          try {
            const quote = await fetchStockData(symbolToLoad);
            if (livePanel && livePanelSymbol === symbolToLoad) {
              lastQuote = quote;
              livePanel.webview.postMessage(toLivePanelQuoteMessage(quote));
            }
          } catch {
            if (livePanel && livePanelSymbol === symbolToLoad) {
              livePanel.webview.postMessage({ type: 'error' });
            }
          }
        }
        return;
      }

      if (message.type === 'selectSymbol' && typeof message.symbol === 'string') {
        await handleLivePanelSymbolSelection(message.symbol);
        return;
      }

      if (message.type === 'removeSymbol' && typeof message.symbol === 'string') {
        await handleLivePanelRemoveSymbol(message.symbol);
        return;
      }

      if (message.type === 'addCurrentSymbol' && typeof message.symbol === 'string') {
        await handleLivePanelAddCurrentSymbol(message.symbol);
        return;
      }

      if (message.type === 'searchSymbol' && typeof message.symbol === 'string') {
        await handleLivePanelSymbolSelection(message.symbol);
        return;
      }

      if (
        message.type === 'moveSymbol' &&
        typeof message.symbol === 'string' &&
        (message.direction === 'up' || message.direction === 'down')
      ) {
        await handleLivePanelMoveSymbol(message.symbol, message.direction);
        return;
      }

      if (message.type === 'createGroup') {
        await handleLivePanelCreateGroup();
        return;
      }

      if (message.type === 'switchGroup' && typeof message.group === 'string') {
        await handleLivePanelSwitchGroup(message.group);
        return;
      }

      if (
        message.type === 'renameGroup' &&
        typeof message.from === 'string' &&
        typeof message.to === 'string'
      ) {
        await handleLivePanelRenameGroup(message.from, message.to);
        return;
      }

      if (message.type === 'deleteGroup' && typeof message.group === 'string') {
        await handleLivePanelDeleteGroup(message.group);
        return;
      }

      if (message.type === 'analyzeGroup') {
        await analyzeWatchlistGroupDecisions(typeof message.group === 'string' ? message.group : undefined);
        return;
      }

      if (message.type === 'configureRisk' && typeof message.symbol === 'string') {
        await configureSymbolTakeProfitStopLoss(message.symbol);
        return;
      }

      if (message.type === 'backtestSymbol' && typeof message.symbol === 'string') {
        await runMiniBacktestForSymbol(message.symbol);
        return;
      }

      if (
        message.type === 'setPositionShares' &&
        typeof message.symbol === 'string' &&
        typeof message.shares === 'number'
      ) {
        await handleLivePanelSetPositionShares(
          message.symbol,
          message.shares,
          typeof message.avgCost === 'number' ? message.avgCost : undefined
        );
      }
    });
  } else {
    livePanel.title = title;
    livePanel.reveal(vscode.ViewColumn.One);
  }

  pendingLivePanelQuote = initialQuote;
  livePanel.webview.html = buildLiveStockHTML(symbol);

  restartLivePanelPolling();
  return livePanel;
}

function showDetailPanel(context: vscode.ExtensionContext) {
  const symbol = lastQuote?.symbol ?? activeSymbol;
  createOrReuseLivePanel(symbol, lastQuote, `${symbol} - Live`);
}

function showSearchResultPanel(q: StockQuote) {
  createOrReuseLivePanel(q.symbol, q, `${q.symbol} - ${q.longName}`);
}

function getSelectableSymbols(): string[] {
  const set = new Set<string>();
  for (const symbol of watchlistSymbols) {
    set.add(symbol.trim().toUpperCase());
  }
  if (activeSymbol) {
    set.add(activeSymbol.trim().toUpperCase());
  }
  return Array.from(set).filter((symbol) => symbol && isLikelyUsTicker(symbol));
}

async function pickSymbolForAction(title: string, placeHolder: string): Promise<string | undefined> {
  const symbols = getSelectableSymbols();
  if (symbols.length === 0) {
    return undefined;
  }

  if (symbols.length === 1) {
    return symbols[0];
  }

  const picked = await vscode.window.showQuickPick(
    symbols.map((symbol) => ({
      label: symbol,
      description: symbol === activeSymbol ? 'Current active symbol' : undefined,
    })),
    { title, placeHolder }
  );
  return picked?.label;
}

async function configureSymbolTakeProfitStopLoss(symbolFromUI?: string) {
  const normalizedFromUI = String(symbolFromUI ?? '').trim().toUpperCase();
  const symbol = normalizedFromUI && isLikelyUsTicker(normalizedFromUI)
    ? normalizedFromUI
    : await pickSymbolForAction('Configure TP/SL', 'Choose a symbol to configure TP/SL percentages');
  if (!symbol) {
    vscode.window.showInformationMessage('No symbol available to configure.');
    return;
  }

  const current = getSymbolRiskConfig(symbol);
  const tpInput = await vscode.window.showInputBox({
    title: `Take Profit % (${symbol})`,
    prompt: 'Set take-profit percentage (e.g. 10 means +10%)',
    value: current.takeProfitPercent.toString(),
    validateInput: (value) => {
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0 || n > 200) {
        return 'Enter a number between 0 and 200.';
      }
      return undefined;
    },
  });

  if (!tpInput) {
    return;
  }

  const slInput = await vscode.window.showInputBox({
    title: `Stop Loss % (${symbol})`,
    prompt: 'Set stop-loss percentage (e.g. 5 means -5%)',
    value: current.stopLossPercent.toString(),
    validateInput: (value) => {
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0 || n >= 100) {
        return 'Enter a number between 0 and 100.';
      }
      return undefined;
    },
  });

  if (!slInput) {
    return;
  }

  const updated = await setSymbolRiskConfig(symbol, Number(tpInput), Number(slInput));
  if (!updated) {
    vscode.window.showWarningMessage('Invalid TP/SL configuration.');
    return;
  }

  vscode.window.showInformationMessage(
    `Updated ${symbol} TP/SL to +${Number(tpInput).toFixed(2)}% / -${Number(slInput).toFixed(2)}%.`
  );

  if (symbol === activeSymbol) {
    await refreshStock({ advanceAfterSuccess: false });
  }
}

function computeSmaAt(closes: number[], endIndexInclusive: number, window: number): number | null {
  if (endIndexInclusive < window - 1) {
    return null;
  }
  let sum = 0;
  for (let i = endIndexInclusive - window + 1; i <= endIndexInclusive; i++) {
    sum += closes[i];
  }
  return sum / window;
}

async function runMiniBacktestForSymbol(symbolFromUI?: string) {
  const normalizedFromUI = String(symbolFromUI ?? '').trim().toUpperCase();
  const symbol = normalizedFromUI && isLikelyUsTicker(normalizedFromUI)
    ? normalizedFromUI
    : await pickSymbolForAction('Run Historical Backtest', 'Choose a symbol to backtest');
  if (!symbol) {
    vscode.window.showInformationMessage('No symbol available to backtest.');
    return;
  }

  const quote = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `Backtesting ${symbol}...`,
      cancellable: false,
    },
    async () => fetchStockData(symbol)
  );

  const history = quote.historyByRange['1y'].length >= 80 ? quote.historyByRange['1y'] : quote.historyByRange['3y'];
  if (!history || history.length < 60) {
    vscode.window.showWarningMessage(`Not enough historical data for ${symbol}.`);
    return;
  }

  const closes = history.map((point) => point.close);
  const initialCapital = 10000;
  let cash = initialCapital;
  let shares = 0;
  let tradeCount = 0;

  for (let i = 19; i < closes.length; i++) {
    const close = closes[i];
    const sma20 = computeSmaAt(closes, i, 20);
    if (sma20 === null) {
      continue;
    }

    if (shares === 0 && close > sma20) {
      const buyShares = Math.floor(cash / close);
      if (buyShares > 0) {
        cash -= buyShares * close;
        shares = buyShares;
        tradeCount += 1;
      }
    } else if (shares > 0 && close < sma20) {
      cash += shares * close;
      shares = 0;
      tradeCount += 1;
    }
  }

  const firstClose = closes[0];
  const lastClose = closes[closes.length - 1];
  const finalValue = cash + shares * lastClose;
  const strategyReturnPct = ((finalValue - initialCapital) / initialCapital) * 100;

  const buyHoldShares = Math.floor(initialCapital / firstClose);
  const buyHoldCash = initialCapital - buyHoldShares * firstClose;
  const buyHoldFinal = buyHoldCash + buyHoldShares * lastClose;
  const buyHoldReturnPct = ((buyHoldFinal - initialCapital) / initialCapital) * 100;

  const panel = vscode.window.createWebviewPanel(
    'stockTrackerBacktest',
    `Backtest - ${symbol}`,
    vscode.ViewColumn.One,
    { enableScripts: false }
  );

  panel.webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Backtest</title>
  <style>
    body { font-family: Segoe UI, sans-serif; margin: 0; padding: 20px; background: #0d1117; color: #e6edf3; }
    .card { max-width: 760px; margin: 0 auto; border: 1px solid #30363d; background: #161b22; border-radius: 12px; padding: 18px; }
    h1 { margin: 0 0 12px; font-size: 20px; }
    .row { display: flex; justify-content: space-between; margin: 8px 0; color: #c9d1d9; }
    .label { color: #8b949e; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${symbol} Mini Backtest (MA20 Crossover)</h1>
    <div class="row"><span class="label">Data points</span><span>${history.length}</span></div>
    <div class="row"><span class="label">Trades</span><span>${tradeCount}</span></div>
    <div class="row"><span class="label">Initial capital</span><span>$${initialCapital.toFixed(2)}</span></div>
    <div class="row"><span class="label">Strategy final value</span><span>$${finalValue.toFixed(2)} (${strategyReturnPct.toFixed(2)}%)</span></div>
    <div class="row"><span class="label">Buy & hold final value</span><span>$${buyHoldFinal.toFixed(2)} (${buyHoldReturnPct.toFixed(2)}%)</span></div>
    <div class="row"><span class="label">Period</span><span>${new Date(history[0].timestamp * 1000).toLocaleDateString()} - ${new Date(history[history.length - 1].timestamp * 1000).toLocaleDateString()}</span></div>
  </div>
</body>
</html>`;
}

async function showWatchlistManager() {
  const action = await vscode.window.showQuickPick(
    [
      { label: '$(add) Add Symbol', value: 'add' },
      { label: '$(trash) Remove Symbol', value: 'remove' },
      { label: '$(move) Reorder Symbols', value: 'reorder' },
      { label: '$(arrow-swap) Set Active Symbol', value: 'active' },
      { label: '$(list-selection) Switch Group', value: 'switch-group' },
      { label: '$(new-file) Create Group', value: 'create-group' },
      { label: '$(edit) Rename Group', value: 'rename-group' },
      { label: '$(x) Delete Group', value: 'delete-group' },
      { label: '$(settings-gear) Configure Symbol TP/SL', value: 'configure-risk' },
      { label: '$(history) Run Symbol Backtest', value: 'backtest' },
      { label: '$(graph) Analyze Group Decisions', value: 'analyze-group' },
      { label: '$(list-unordered) Show Groups', value: 'show-groups' },
      { label: '$(list-ordered) Show Watchlist', value: 'show' },
    ],
    {
      title: 'Stock Watchlist',
      placeHolder: `Group: ${activeGroup}`,
    }
  );

  if (!action) {
    return;
  }

  if (action.value === 'show') {
    vscode.window.showInformationMessage(`Watchlist: ${watchlistSymbols.join(', ')}`);
    return;
  }

  if (action.value === 'show-groups') {
    showWatchlistGroups();
    return;
  }

  if (action.value === 'switch-group') {
    await switchWatchlistGroup();
    return;
  }

  if (action.value === 'create-group') {
    await createWatchlistGroup();
    return;
  }

  if (action.value === 'rename-group') {
    await renameWatchlistGroup();
    return;
  }

  if (action.value === 'delete-group') {
    await deleteWatchlistGroup();
    return;
  }

  if (action.value === 'analyze-group') {
    await analyzeWatchlistGroupDecisions();
    return;
  }

  if (action.value === 'configure-risk') {
    await configureSymbolTakeProfitStopLoss();
    return;
  }

  if (action.value === 'backtest') {
    await runMiniBacktestForSymbol();
    return;
  }

  if (action.value === 'add') {
    await addWatchlistSymbol();
    return;
  }

  if (action.value === 'remove') {
    await removeWatchlistSymbol();
    return;
  }

  if (action.value === 'reorder') {
    await reorderWatchlistSymbols();
    return;
  }

  if (action.value === 'active') {
    const picked = await vscode.window.showQuickPick(
      watchlistSymbols.map((symbol) => ({
        label: symbol,
        description: symbol === activeSymbol ? 'Current active symbol' : undefined,
      })),
      { title: 'Set Active Symbol' }
    );

    if (!picked) {
      return;
    }

    activeSymbol = picked.label;
    activeSymbolIndex = watchlistSymbols.indexOf(activeSymbol);
    await persistWatchlist();
    await refreshStock({ advanceAfterSuccess: false });
  }
}

async function addWatchlistSymbol() {
  const input = await vscode.window.showInputBox({
    title: 'Add Symbol To Watchlist',
    prompt: 'Enter a US stock ticker symbol (e.g. AAPL, TSLA, MSFT)',
    placeHolder: 'e.g. NVDA',
    validateInput: (v) => {
      const symbol = v.trim().toUpperCase();
      if (!symbol) {
        return 'Please enter a symbol';
      }
      if (!isLikelyUsTicker(symbol)) {
        return 'US ticker only (e.g. AAPL, MSFT, BRK.B)';
      }
      if (watchlistSymbols.includes(symbol)) {
        return `${symbol} is already in current group`; 
      }
      return undefined;
    },
  });

  if (!input) {
    return;
  }

  const symbol = input.trim().toUpperCase();
  if (await addWatchlistSymbolByValue(symbol)) {
    vscode.window.showInformationMessage(`${symbol} added to watchlist.`);
  }
}

async function removeWatchlistSymbol() {
  if (watchlistSymbols.length === 0) {
    vscode.window.showInformationMessage('Current group has no symbols to remove.');
    return;
  }

  const picked = await vscode.window.showQuickPick(
    watchlistSymbols.map((symbol) => ({
      label: symbol,
      description: symbol === activeSymbol ? 'Current active symbol' : undefined,
    })),
    { title: 'Remove Symbol From Watchlist' }
  );

  if (!picked) {
    return;
  }

  if (await removeWatchlistSymbolByValue(picked.label)) {
    vscode.window.showInformationMessage(`${picked.label} removed from watchlist.`);
  }
}

async function reorderWatchlistSymbols() {
  if (watchlistSymbols.length <= 1) {
    vscode.window.showInformationMessage('Current group has only one symbol; no reorder needed.');
    return;
  }

  const source = await vscode.window.showQuickPick(
    watchlistSymbols.map((symbol, index) => ({
      label: symbol,
      description: `Current position #${index + 1}`,
    })),
    { title: `Reorder Symbols (${activeGroup})`, placeHolder: 'Choose a symbol to move' }
  );
  if (!source) {
    return;
  }

  const currentIndex = watchlistSymbols.indexOf(source.label);
  const target = await vscode.window.showQuickPick(
    watchlistSymbols.map((symbol, index) => ({
      label: `Position #${index + 1}`,
      description: symbol,
      index,
    })),
    { title: `Move ${source.label} To`, placeHolder: 'Choose target position' }
  );

  if (!target || target.index === currentIndex) {
    return;
  }

  const reordered = [...watchlistSymbols];
  reordered.splice(currentIndex, 1);
  reordered.splice(target.index, 0, source.label);
  await updateWatchlistOrder(reordered);
  vscode.window.showInformationMessage(`${source.label} moved to position #${target.index + 1}.`);
}

async function setActiveWatchlistSymbol() {
  const picked = await vscode.window.showQuickPick(
    watchlistSymbols.map((symbol) => ({
      label: symbol,
      description: symbol === activeSymbol ? 'Current active symbol' : undefined,
    })),
    { title: 'Set Active Symbol' }
  );

  if (!picked) {
    return;
  }

  activeSymbol = picked.label;
  activeSymbolIndex = watchlistSymbols.indexOf(activeSymbol);
  await persistWatchlist();
  await refreshStock({ advanceAfterSuccess: false });
}

function showWatchlistSymbols() {
  vscode.window.showInformationMessage(`Watchlist (${activeGroup}): ${watchlistSymbols.join(', ')}`);
}

function showWelcomePage(context: vscode.ExtensionContext) {
  const panel = vscode.window.createWebviewPanel(
    'stockTrackerWelcome',
    'Jaredinca Stock Tracker',
    vscode.ViewColumn.One,
    {}
  );

  panel.webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Jaredinca Stock Tracker</title>
  <style>
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      background: #0d1117;
      color: #e6edf3;
      margin: 0;
      padding: 32px;
    }
    .container {
      max-width: 760px;
      margin: 0 auto;
      background: #161b22;
      border: 1px solid #30363d;
      border-radius: 12px;
      padding: 24px;
    }
    h1 { margin: 0 0 8px; font-size: 28px; }
    p { color: #8b949e; line-height: 1.6; }
    ul { margin-top: 16px; color: #c9d1d9; }
    li { margin: 8px 0; }
    code {
      background: #21262d;
      border-radius: 6px;
      padding: 2px 6px;
      color: #e6edf3;
    }
  </style>
</head>
<body>
  <div class="container">
    <h1>Jaredinca Stock Tracker</h1>
    <p>Track US stock prices directly in the VS Code status bar.</p>
    <ul>
      <li>Use <code>Stock Tracker: Search Symbol...</code> to search a stock.</li>
      <li>Use <code>Stock Tracker: Manage Watchlist</code> to manage your watchlist.</li>
      <li>Click the status bar quote to open the live detail panel.</li>
    </ul>
  </div>
</body>
</html>`;
}

export function activate(context: vscode.ExtensionContext) {
  loadWatchlistFromConfig();

  // Main stock status bar item (click -> detail)
  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusBarItem.command = 'stockTracker.showDetail';
  statusBarItem.text = `$(loading~spin) ${activeSymbol} loading...`;
  statusBarItem.show();
  context.subscriptions.push(statusBarItem);

  // Commands
  context.subscriptions.push(
    vscode.commands.registerCommand('stockTracker.refresh', () => {
      refreshStock();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('stockTracker.watchlist.manage', async () => {
      await showWatchlistManager();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('stockTracker.watchlist.add', async () => {
      await addWatchlistSymbol();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('stockTracker.watchlist.remove', async () => {
      await removeWatchlistSymbol();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('stockTracker.watchlist.setActive', async () => {
      await setActiveWatchlistSymbol();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('stockTracker.watchlist.show', () => {
      showWatchlistSymbols();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('stockTracker.watchlist.switchGroup', async () => {
      await switchWatchlistGroup();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('stockTracker.watchlist.next', async () => {
      moveToNextWatchlistSymbol();
      await refreshStock({ advanceAfterSuccess: false });
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('stockTracker.watchlist.analyzeGroup', async () => {
      await analyzeWatchlistGroupDecisions();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('stockTracker.configureRisk', async () => {
      await configureSymbolTakeProfitStopLoss();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('stockTracker.backtestSymbol', async () => {
      await runMiniBacktestForSymbol();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('stockTracker.showDetail', () => {
      showDetailPanel(context);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('stockTracker.welcome', () => {
      showWelcomePage(context);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('stockTracker.searchSymbol', async () => {
      await searchSymbol();
    })
  );

  // Show welcome page on first install
  const hasShownWelcome = context.globalState.get<boolean>('welcomeShown', false);
  if (!hasShownWelcome) {
    showWelcomePage(context);
    context.globalState.update('welcomeShown', true);
  }

  // React to config changes
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('stockTracker')) {
        if (e.affectsConfiguration('stockTracker.priceAlertsBySymbol')) {
          triggeredPriceAlertKeys.clear();
        }
        loadWatchlistFromConfig();
        scheduleRefresh();
        restartLivePanelPolling();
        syncLivePanelWatchlist();
        if (livePanel && livePanel.visible && livePanelSymbol) {
          fetchStockData(livePanelSymbol)
            .then((quote) => {
              livePanel?.webview.postMessage(toLivePanelQuoteMessage(quote));
            })
            .catch(() => {
              livePanel?.webview.postMessage({ type: 'error' });
            });
        }
        refreshStock({ advanceAfterSuccess: false });
      }
    })
  );

  // Initial fetch + schedule
  refreshStock();
  scheduleRefresh();
}

export function deactivate() {
  if (refreshTimer) {
    clearInterval(refreshTimer);
  }
}


