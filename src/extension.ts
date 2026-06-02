import * as vscode from 'vscode';
import YahooFinance from 'yahoo-finance2';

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

const yahooFinance = new YahooFinance({ suppressNotices: ['yahooSurvey'] });

let statusBarItem: vscode.StatusBarItem;
let refreshTimer: NodeJS.Timeout | undefined;
let lastQuote: StockQuote | undefined;
let isLoading = false;
let activeSymbol = 'GOOGL';
let watchlistSymbols: string[] = ['GOOGL'];
let activeSymbolIndex = 0;
let livePanel: vscode.WebviewPanel | undefined;
let livePanelTimer: NodeJS.Timeout | undefined;
let livePanelSymbol: string | undefined;
let pendingLivePanelQuote: StockQuote | undefined;

interface LivePanelQuoteMessage {
  type: 'quote';
  quote: StockQuote;
  watchlist: string[];
  activeSymbol: string;
}

interface LivePanelWatchlistMessage {
  type: 'watchlist';
  watchlist: string[];
  activeSymbol: string;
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

interface LivePanelReadyMessage {
  type: 'ready';
}

type LivePanelInboundMessage =
  | LivePanelSelectSymbolMessage
  | LivePanelRemoveSymbolMessage
  | LivePanelAddCurrentSymbolMessage
  | LivePanelSearchSymbolMessage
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
  price: number;
  ma20: number | null;
  rsi14: number | null;
  decisionScore: number;
}) {
  const config = vscode.workspace.getConfiguration('stockTracker');
  const capital = Math.max(1000, config.get<number>('modelCapital', 10000));
  const riskPercent = Math.max(0.1, Math.min(5, config.get<number>('modelRiskPercent', 1)));
  const maxPositionPercent = Math.max(1, Math.min(100, config.get<number>('modelMaxPositionPercent', 20)));
  const sellPercent = Math.max(5, Math.min(100, config.get<number>('modelSellPercent', 30)));
  const positionShares = Math.max(0, config.get<number>('positionShares', 0));
  const positionAvgCost = Math.max(0, config.get<number>('positionAvgCost', 0));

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
  const stopPrice = positionAvgCost > 0
    ? positionAvgCost * 0.95
    : (params.ma20 !== null ? Math.min(params.ma20, params.price * 0.97) : params.price * 0.95);
  const takeProfitPrice = positionAvgCost > 0
    ? positionAvgCost * 1.10
    : params.price * 1.08;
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
  const simplePlan = computeSimplePlan({
    price,
    ma20,
    rsi14,
    decisionScore: decision.score,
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

function setWatchlistSymbols(symbols: string[], preferredActiveSymbol?: string) {
  watchlistSymbols = symbols.length > 0 ? symbols : ['GOOGL'];

  if (preferredActiveSymbol && watchlistSymbols.includes(preferredActiveSymbol)) {
    activeSymbol = preferredActiveSymbol;
  } else if (!watchlistSymbols.includes(activeSymbol)) {
    activeSymbol = watchlistSymbols[0];
  }

  activeSymbolIndex = Math.max(0, watchlistSymbols.indexOf(activeSymbol));
}

function loadWatchlistFromConfig() {
  const config = vscode.workspace.getConfiguration('stockTracker');
  const configuredSymbol = String(config.get<string>('symbol', 'GOOGL')).trim().toUpperCase();
  const parsedWatchlist = parseWatchlistSymbols(config.get<unknown>('watchlist', ['GOOGL']));

  setWatchlistSymbols(parsedWatchlist.length > 0 ? parsedWatchlist : ['GOOGL'], configuredSymbol || undefined);
}

async function persistWatchlist(updateSymbol = true) {
  const config = vscode.workspace.getConfiguration('stockTracker');
  await config.update('watchlist', watchlistSymbols, vscode.ConfigurationTarget.Global);
  if (updateSymbol) {
    await config.update('symbol', activeSymbol, vscode.ConfigurationTarget.Global);
  }
}

function moveToNextWatchlistSymbol() {
  if (watchlistSymbols.length <= 1) {
    return;
  }
  activeSymbolIndex = (activeSymbolIndex + 1) % watchlistSymbols.length;
  activeSymbol = watchlistSymbols[activeSymbolIndex];
}

function updateStatusBar(quote: StockQuote) {
  const arrow = quote.change >= 0 ? '▲' : '▼';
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
    ? ` · ${activeSymbolIndex + 1}/${watchlistSymbols.length}`
    : '';
  statusBarItem.text = `$(graph) ${quote.symbol} $${quote.price.toFixed(2)} ${arrow}${sign}${quote.changePercent.toFixed(2)}% · ${modelBadge}${watchlistTip}`;
  statusBarItem.color = color;
  statusBarItem.tooltip = new vscode.MarkdownString(
    `**${quote.longName}** (${quote.symbol})\n\n` +
    `| | |\n|---|---|\n` +
    `| 💰 Price | **$${quote.price.toFixed(2)}** |\n` +
    `| 📈 Change | ${sign}$${quote.change.toFixed(2)} (${sign}${quote.changePercent.toFixed(2)}%) |\n` +
    `| 🧠 Rating | ${formatRecommendationLabel(quote.recommendationKey)}${quote.recommendationMean !== null ? ` (${quote.recommendationMean.toFixed(2)})` : ''} |\n` +
    `| 🤖 Model | ${quote.simpleAction} (${quote.simpleConfidence}%) |\n` +
    `| 🧾 Position | Now ${quote.currentPositionPercent.toFixed(1)}% -> Target ${quote.targetPositionPercent.toFixed(1)}% |\n` +
    `| 🛒 Buy Plan | $${quote.suggestedBuyAmount.toFixed(0)} @ $${quote.suggestedBuyPrice.toFixed(2)} (${quote.suggestedBuyShares} sh) |\n` +
    `| 💸 Sell Plan | $${quote.suggestedSellAmount.toFixed(0)} @ $${quote.suggestedSellPrice.toFixed(2)} (${quote.suggestedSellShares} sh) |\n` +
    `| 🛡️ TP/SL | TP $${quote.suggestedTakeProfitPrice.toFixed(2)} / SL $${quote.suggestedStopLossPrice.toFixed(2)} |\n` +
    `| 🎯 Target | ${quote.targetMeanPrice !== null ? `$${quote.targetMeanPrice.toFixed(2)}` : '—'} |\n` +
    `| 🔓 Open | $${quote.open.toFixed(2)} |\n` +
    `| ⬆️ Day High | $${quote.dayHigh.toFixed(2)} |\n` +
    `| ⬇️ Day Low | $${quote.dayLow.toFixed(2)} |\n` +
    `| 📊 Volume | ${formatVolume(quote.volume)} |\n` +
    `| 🗓️ 52W High | $${quote.fiftyTwoWeekHigh.toFixed(2)} |\n` +
    `| 🗓️ 52W Low | $${quote.fiftyTwoWeekLow.toFixed(2)} |\n\n` +
    `*Market: ${quote.marketState} · Updated: ${quote.timestamp.toLocaleTimeString()}*\n` +
    `*Watchlist: ${watchlistSymbols.join(', ')}*\n\n` +
    `Click to show detail panel`
  );
  statusBarItem.tooltip.isTrusted = true;
}

async function refreshStock(options?: { advanceAfterSuccess?: boolean }) {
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
    statusBarItem.text = `$(graph) ${activeSymbol} ❌ 网络错误`;
    statusBarItem.color = undefined;
    statusBarItem.tooltip = `获取股价失败，可能需要代理。点击重试。\n错误: ${err}`;
    if (livePanel && livePanel.visible && livePanelSymbol === activeSymbol) {
      livePanel.webview.postMessage({ type: 'error' });
    }
    vscode.window.showErrorMessage(`Stock Tracker: 获取股价失败，请检查网络或代理设置。`, '重试').then(sel => {
      if (sel === '重试') { refreshStock(); }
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

function buildLiveStockHTML(symbol: string): string {
  const logoStyle = 'background: linear-gradient(135deg, #0ea5e9, #10b981);';
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${symbol} Live</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #0d1117; color: #e6edf3; padding: 32px; min-height: 100vh; }
    .layout { display: grid; grid-template-columns: minmax(0, 1fr) 280px; gap: 20px; max-width: 1400px; margin: 0 auto; }
    .main { min-width: 0; }
    .sidebar { position: sticky; top: 24px; align-self: start; }
    .header { display: flex; align-items: flex-start; justify-content: space-between; margin-bottom: 32px; }
    .logo-row { display: flex; align-items: center; gap: 16px; }
    .company-row { display:flex; align-items:center; gap:10px; }
    .logo { width: 52px; height: 52px; border-radius: 12px; ${logoStyle} display: flex; align-items: center; justify-content: center; font-size: 20px; font-weight: 900; color: white; }
    .company-name { font-size: 22px; font-weight: 700; }
    .quick-add-btn { border:1px solid #1f6feb; background:#111f33; color:#c9d1d9; border-radius:8px; padding:4px 10px; font-size:12px; cursor:pointer; }
    .quick-add-btn:hover { background:#1f6feb; color:#fff; }
    .quick-add-btn[disabled] { border-color:#30363d; background:#161b22; color:#6e7681; cursor:not-allowed; }
    .ticker { font-size: 14px; color: #8b949e; margin-top: 2px; }
    .header-tools { display:flex; align-items:center; gap:8px; }
    .lang-toggle { border:1px solid #30363d; background:#0d1117; color:#c9d1d9; border-radius:999px; padding:4px 10px; font-size:12px; cursor:pointer; }
    .lang-toggle:hover { border-color:#1f6feb; color:#e6edf3; }
    .market-state { font-size: 13px; padding: 4px 12px; border-radius: 20px; background: #161b22; border: 1px solid #30363d; color: #8b949e; }
    .price-block { margin-bottom: 32px; }
    .price { font-size: 52px; font-weight: 700; line-height: 1; margin-bottom: 8px; transition: color 0.4s; }
    .price span { font-size: 24px; color: #8b949e; }
    .change-badge { display: inline-flex; align-items: center; gap: 6px; padding: 6px 16px; border-radius: 8px; font-size: 18px; font-weight: 600; transition: background 0.4s, color 0.4s; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 16px; margin-bottom: 32px; }
    .card { background: #161b22; border: 1px solid #30363d; border-radius: 12px; padding: 20px; }
    .card-label { font-size: 12px; color: #8b949e; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 8px; }
    .card-value { font-size: 20px; font-weight: 600; }
    .decision-card { margin-bottom:16px; }
    .decision-top { display:flex; align-items:center; justify-content:space-between; gap:12px; margin-bottom:10px; }
    .decision-score { font-size:34px; font-weight:800; line-height:1; }
    .decision-signal { border:1px solid #30363d; border-radius:999px; padding:4px 10px; font-size:12px; font-weight:700; }
    .decision-notes { color:#8b949e; font-size:13px; line-height:1.4; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .decision-plan { margin-top:8px; color:#c9d1d9; font-size:13px; line-height:1.4; }
    .decision-plan-sub { margin-top:6px; color:#8b949e; font-size:12px; line-height:1.45; }
    .decision-thresholds { margin-top:10px; font-size:12px; color:#6e7681; }
    .bar-container { background: #21262d; border-radius: 4px; height: 6px; margin-top: 8px; overflow: hidden; }
    .bar-fill { height: 100%; border-radius: 4px; transition: width 0.6s; }
    .chart-card { margin-bottom: 16px; }
    .chart-head { display:flex; align-items:center; justify-content:space-between; gap:12px; margin-bottom: 8px; }
    .chart-ranges { display:flex; flex-wrap:wrap; gap:6px; }
    .chart-range-btn { border:1px solid #30363d; background:#0d1117; color:#8b949e; border-radius:999px; padding:3px 10px; font-size:11px; cursor:pointer; }
    .chart-range-btn:hover { border-color:#1f6feb; color:#e6edf3; }
    .chart-range-btn.active { border-color:#1f6feb; background:#111f33; color:#e6edf3; }
    .chart-legend { display:flex; align-items:center; gap:10px; color:#8b949e; font-size:11px; }
    .chart-legend-item { display:flex; align-items:center; gap:5px; }
    .chart-legend-swatch { width:10px; height:2px; border-radius:2px; }
    .chart-legend-item.muted { opacity:0.35; }
    .chart-legend-pre { background:#38bdf8; }
    .chart-legend-regular { background:#1f6feb; }
    .chart-legend-post { background:#f59e0b; }
    .chart-meta { display:flex; justify-content:space-between; gap:12px; margin-bottom:12px; color:#8b949e; font-size:13px; }
    .chart-wrap { position:relative; background:#0d1117; border:1px solid #30363d; border-radius:10px; padding:12px; }
    .chart-svg { width:100%; height:180px; display:block; }
    .chart-yaxis { position:absolute; right:8px; top:8px; bottom:8px; width:72px; pointer-events:none; color:#8b949e; font-size:11px; display:flex; flex-direction:column; justify-content:space-between; align-items:flex-end; }
    .chart-yaxis span { background:#0d1117cc; padding:1px 6px; border-radius:4px; }
    .chart-hover-tooltip { position:absolute; pointer-events:none; display:none; z-index:2; background:#111827; color:#e6edf3; border:1px solid #374151; border-radius:8px; padding:6px 8px; font-size:12px; line-height:1.35; white-space:nowrap; }
    .chart-axis { display:flex; justify-content:space-between; margin-top:8px; color:#6e7681; font-size:12px; }
    .footer { color: #484f58; font-size: 12px; text-align: center; margin-top: 16px; }
    .watchlist-card { background: #161b22; border: 1px solid #30363d; border-radius: 12px; padding: 16px; }
    .watchlist-search { display:flex; gap:8px; margin-bottom: 12px; }
    .watchlist-search-input { flex:1; min-width:0; border:1px solid #30363d; background:#0d1117; color:#e6edf3; border-radius:8px; padding:6px 8px; font-size:12px; }
    .watchlist-search-input:focus { outline:none; border-color:#1f6feb; }
    .watchlist-search-btn { border:1px solid #1f6feb; background:#111f33; color:#c9d1d9; border-radius:8px; padding:6px 10px; font-size:12px; cursor:pointer; }
    .watchlist-search-btn:hover { background:#1f6feb; color:#fff; }
    .watchlist-head { display:flex; align-items:center; justify-content:space-between; margin-bottom: 10px; }
    .watchlist-title { font-size: 12px; color: #8b949e; text-transform: uppercase; letter-spacing: 0.5px; }
    .watchlist-list { display: flex; flex-direction: column; gap: 8px; }
    .watchlist-item { display:flex; align-items:center; justify-content:space-between; gap:8px; background: #0d1117; border: 1px solid #30363d; color: #8b949e; border-radius: 10px; padding: 10px 12px; font-weight: 600; cursor: pointer; transition: border-color .2s, color .2s, background .2s; }
    .watchlist-symbol { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .watchlist-remove { border:1px solid #30363d; background:#161b22; color:#8b949e; border-radius:6px; width:22px; height:22px; font-size:14px; line-height:1; cursor:pointer; }
    .watchlist-remove:hover { border-color:#ef4444; color:#ef4444; }
    .watchlist-item:hover { border-color: #1f6feb; color: #e6edf3; }
    .watchlist-item.active { border-color: #1f6feb; color: #e6edf3; background: #111f33; }
    .watchlist-empty { color: #6e7681; font-size: 13px; }
    .live-dot { display: inline-block; width: 8px; height: 8px; background: #22c55e; border-radius: 50%; margin-right: 6px; animation: pulse 1.5s infinite; }
    @keyframes pulse { 0%,100%{opacity:1} 50%{opacity:0.3} }
    .loading { opacity: 0.4; font-style: italic; }
    .flash-up { animation: flashUp 0.6s; }
    .flash-down { animation: flashDown 0.6s; }
    @keyframes flashUp { 0%{background:#052e16} 100%{background:transparent} }
    @keyframes flashDown { 0%{background:#2d1117} 100%{background:transparent} }
    @media (max-width: 1100px) {
      .layout { grid-template-columns: 1fr; }
      .sidebar { position: static; }
    }
  </style>
</head>
<body>
  <div class="layout">
  <main class="main">
  <div class="header">
    <div class="logo-row">
      <div class="logo" id="logo">ST</div>
      <div>
        <div class="company-row">
          <div class="company-name" id="longName" class="loading">Loading...</div>
          <button id="quickAddWatchlist" class="quick-add-btn" type="button">+ Watchlist</button>
        </div>
        <div class="ticker" id="ticker">${symbol}</div>
      </div>
    </div>
    <div class="header-tools">
      <button id="langToggle" class="lang-toggle" type="button">中文</button>
      <div class="market-state" id="marketState">—</div>
    </div>
  </div>

  <div class="price-block">
    <div class="price" id="price"><span>$</span><span id="priceVal">—</span></div>
    <div class="change-badge" id="changeBadge">—</div>
  </div>

  <div class="grid">
    <div class="card"><div class="card-label" id="labelOpen">Open</div><div class="card-value" id="open">—</div></div>
    <div class="card"><div class="card-label" id="labelPrevClose">Prev Close</div><div class="card-value" id="prevClose">—</div></div>
    <div class="card"><div class="card-label" id="labelDayHigh">Day High</div><div class="card-value" id="dayHigh" style="color:#22c55e">—</div></div>
    <div class="card"><div class="card-label" id="labelDayLow">Day Low</div><div class="card-value" id="dayLow" style="color:#ef4444">—</div></div>
    <div class="card"><div class="card-label" id="labelVolume">Volume</div><div class="card-value" id="volume">—</div></div>
  </div>

  <div class="grid" style="margin-top:-8px">
    <div class="card"><div class="card-label" id="labelAnalystRating">Analyst Rating</div><div class="card-value" id="recommendationKey">—</div></div>
    <div class="card"><div class="card-label" id="labelRatingScore">Rating Score</div><div class="card-value" id="recommendationMean">—</div></div>
    <div class="card"><div class="card-label" id="labelTargetMean">Target Mean</div><div class="card-value" id="targetMeanPrice">—</div></div>
  </div>

  <div class="card" style="margin-bottom:16px">
    <div class="card-label" id="labelAnalystMix">Analyst Mix</div>
    <div class="card-value" id="analystMix" style="font-size:16px;line-height:1.6">—</div>
  </div>

  <div class="card decision-card">
    <div class="card-label" id="labelDecisionReference">Buy/Sell Reference</div>
    <div class="decision-top">
      <div class="decision-score" id="decisionScore">—</div>
      <div class="decision-signal" id="decisionSignal">—</div>
    </div>
    <div class="decision-notes" id="decisionNotes">—</div>
    <div class="decision-plan" id="decisionPlan">—</div>
    <div class="decision-plan-sub" id="decisionPlanSub">—</div>
    <div class="decision-thresholds" id="decisionThresholds">Thresholds: Buy Bias ≥ 67, Neutral 35-66, Reduce Risk ≤ 34</div>
  </div>

  <div class="grid" style="margin-top:-8px">
    <div class="card"><div class="card-label" id="labelForwardPE">Forward PE</div><div class="card-value" id="forwardPE">—</div></div>
    <div class="card"><div class="card-label" id="labelPEG">PEG</div><div class="card-value" id="pegRatio">—</div></div>
    <div class="card"><div class="card-label" id="labelRevenueYoY">Revenue YoY</div><div class="card-value" id="revenueGrowthYoY">—</div></div>
    <div class="card"><div class="card-label" id="labelEPSYoY">EPS YoY</div><div class="card-value" id="epsGrowthYoY">—</div></div>
    <div class="card"><div class="card-label" id="labelDebtEquity">Debt / Equity</div><div class="card-value" id="debtToEquity">—</div></div>
    <div class="card"><div class="card-label" id="labelFreeCashFlow">Free Cash Flow</div><div class="card-value" id="freeCashFlow">—</div></div>
    <div class="card"><div class="card-label" id="labelMAStack">MA 20 / 50 / 200</div><div class="card-value" id="maStack" style="font-size:15px">—</div></div>
    <div class="card"><div class="card-label" id="labelRSI14">RSI (14)</div><div class="card-value" id="rsi14">—</div></div>
    <div class="card"><div class="card-label" id="labelNextEarnings">Next Earnings</div><div class="card-value" id="earningsDate">—</div></div>
    <div class="card"><div class="card-label" id="labelEarningsCountdown">Earnings Countdown</div><div class="card-value" id="earningsCountdown">—</div></div>
  </div>

  <div class="card chart-card">
    <div class="chart-head">
      <div class="card-label" id="chartTitle">3M Price Trend</div>
      <div class="chart-legend" id="chartLegend">
        <span class="chart-legend-item" id="legendPre"><span class="chart-legend-swatch chart-legend-pre"></span><span id="legendPreText">Pre</span></span>
        <span class="chart-legend-item" id="legendRegular"><span class="chart-legend-swatch chart-legend-regular"></span><span id="legendRegularText">Regular</span></span>
        <span class="chart-legend-item" id="legendPost"><span class="chart-legend-swatch chart-legend-post"></span><span id="legendPostText">Post</span></span>
      </div>
      <div class="chart-ranges" id="chartRanges">
        <button id="rangeBtnDayRegular" class="chart-range-btn" data-range="dayRegular" type="button">Day</button>
        <button id="rangeBtnDayExtended" class="chart-range-btn" data-range="dayExtended" type="button">Day + Ext</button>
        <button id="rangeBtn5d" class="chart-range-btn" data-range="5d" type="button">5D</button>
        <button id="rangeBtn1m" class="chart-range-btn" data-range="1m" type="button">1M</button>
        <button id="rangeBtn3m" class="chart-range-btn active" data-range="3m" type="button">3M</button>
        <button id="rangeBtn1y" class="chart-range-btn" data-range="1y" type="button">1Y</button>
        <button id="rangeBtn3y" class="chart-range-btn" data-range="3y" type="button">3Y</button>
      </div>
    </div>
    <div class="chart-meta">
      <span id="chartStart">—</span>
      <span id="chartRange">—</span>
      <span id="chartDelta">—</span>
      <span id="chartEnd">—</span>
    </div>
    <div class="chart-wrap">
      <svg class="chart-svg" viewBox="0 0 640 180" preserveAspectRatio="none">
        <polyline id="chartArea" fill="none" stroke="#1f6feb22" stroke-width="24" stroke-linecap="round" stroke-linejoin="round" points="" />
        <polyline id="chartLine" fill="none" stroke="#1f6feb" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" points="" />
        <polyline id="chartLinePre" fill="none" stroke="#38bdf8" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" points="" />
        <polyline id="chartLinePost" fill="none" stroke="#f59e0b" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" points="" />
        <line id="chartPrevCloseLine" x1="0" y1="0" x2="640" y2="0" stroke="#f59e0b" stroke-width="1.5" stroke-dasharray="5 4" opacity="0" />
        <text id="chartPrevCloseLabel" x="8" y="0" fill="#fbbf24" font-size="11" opacity="0">Prev Close</text>
        <line id="chartHoverLine" x1="0" y1="10" x2="0" y2="170" stroke="#94a3b8" stroke-width="1" stroke-dasharray="3 3" opacity="0" />
        <circle id="chartHoverDot" cx="0" cy="0" r="4.5" fill="#e6edf3" stroke="#1f6feb" stroke-width="2" opacity="0" />
      </svg>
      <div class="chart-yaxis">
        <span id="chartYMax">—</span>
        <span id="chartYMin">—</span>
      </div>
      <div id="chartHoverTooltip" class="chart-hover-tooltip"></div>
      <div class="chart-axis">
        <span id="chartAxisStart">—</span>
        <span id="chartAxisEnd">—</span>
      </div>
    </div>
  </div>

  <div class="card" style="margin-bottom:16px">
    <div class="card-label" id="label52WeekRange">52-Week Range</div>
    <div style="display:flex;justify-content:space-between;margin-top:8px;font-size:14px;color:#8b949e">
      <span id="w52low" style="color:#ef4444">—</span>
      <span id="w52cur" style="color:#e6edf3;font-weight:600">—</span>
      <span id="w52high" style="color:#22c55e">—</span>
    </div>
    <div class="bar-container"><div class="bar-fill" id="rangeBar" style="width:0%;background:#22c55e"></div></div>
  </div>

  <div class="footer"><span class="live-dot"></span><span id="liveLabel">Live</span> · <span id="updatedAt">waiting for data...</span> · <span id="sourceLabel">Price and analyst data from Yahoo Finance</span></div>
  </main>

  <aside class="sidebar">
    <div class="watchlist-card">
      <form id="watchlistSearch" class="watchlist-search">
        <input id="watchlistSearchInput" class="watchlist-search-input" type="text" placeholder="Search symbol (e.g. TSLA)" autocomplete="off" />
        <button class="watchlist-search-btn" type="submit">Go</button>
      </form>
      <div class="watchlist-head">
        <div class="watchlist-title">Watchlist</div>
      </div>
      <div id="watchlist" class="watchlist-list">
        <div class="watchlist-empty">No symbols</div>
      </div>
    </div>
  </aside>
  </div>

  <script>
    const vscode = acquireVsCodeApi();
    const i18n = {
      en: {
        switchText: '中文',
        quickAdd: '+ Watchlist',
        inWatchlist: 'In Watchlist',
        watchlist: 'Watchlist',
        noSymbols: 'No symbols',
        removeFromWatchlist: 'Remove from watchlist',
        live: 'Live',
        waitingData: 'waiting for data...',
        fetchFailed: 'fetch failed, retrying...',
        source: 'Price and analyst data from Yahoo Finance',
        chartTitleSuffix: ' Price Trend',
        prevClose: 'Prev Close ',
        dayAgo: ' day(s) ago',
        dayToday: 'Today',
        dayLeft: ' day(s)',
        noClearSignal: 'No strong signals yet, waiting for clearer trend.',
        noPlan: 'Position plan unavailable.',
        decisionThresholds: 'Thresholds: Buy Bias >= 67, Neutral 35-66, Reduce Risk <= 34',
        action: { buy: 'Buy', hold: 'Hold', sell: 'Sell' },
        labels: {
          open: 'Open',
          prevClose: 'Prev Close',
          dayHigh: 'Day High',
          dayLow: 'Day Low',
          volume: 'Volume',
          analystRating: 'Analyst Rating',
          ratingScore: 'Rating Score',
          targetMean: 'Target Mean',
          analystMix: 'Analyst Mix',
          decisionReference: 'Buy/Sell Reference',
          forwardPE: 'Forward PE',
          peg: 'PEG',
          revenueYoY: 'Revenue YoY',
          epsYoY: 'EPS YoY',
          debtEquity: 'Debt / Equity',
          freeCashFlow: 'Free Cash Flow',
          maStack: 'MA 20 / 50 / 200',
          rsi14: 'RSI (14)',
          nextEarnings: 'Next Earnings',
          earningsCountdown: 'Earnings Countdown',
          w52Range: '52-Week Range',
        },
        legend: { pre: 'Pre', regular: 'Regular', post: 'Post' },
        rangeButtons: { dayRegular: 'Day', dayExtended: 'Day + Ext', d5: '5D', m1: '1M', m3: '3M', y1: '1Y', y3: '3Y' },
        chart: { noHistory: 'No history', rangePrefix: 'Range ' },
        analystMixLabels: { strongBuy: 'Strong Buy', buy: 'Buy', hold: 'Hold', sell: 'Sell', strongSell: 'Strong Sell' },
        recommendation: {
          strongBuy: 'Strong Buy',
          buy: 'Buy',
          hold: 'Hold',
          underperform: 'Underperform',
          sell: 'Sell',
          strongSell: 'Strong Sell',
          noRating: 'No Rating',
        },
        market: {
          REGULAR: '🟢 Market Open',
          PRE: '🌅 Pre-Market',
          PREPRE: '🌅 Pre-Market',
          POST: '🌙 After-Hours',
          POSTPOST: '🌙 After-Hours',
          CLOSED: '🔴 Market Closed'
        },
      },
      zh: {
        switchText: 'English',
        quickAdd: '+ 自选',
        inWatchlist: '已在自选',
        watchlist: '自选列表',
        noSymbols: '暂无股票',
        removeFromWatchlist: '从自选移除',
        live: '实时',
        waitingData: '等待数据中...',
        fetchFailed: '拉取失败，正在重试...',
        source: '价格与分析师数据来自 Yahoo Finance',
        chartTitleSuffix: ' 价格趋势',
        prevClose: '昨收 ',
        dayAgo: ' 天前',
        dayToday: '今天',
        dayLeft: ' 天',
        noClearSignal: '当前信号有限，等待更清晰趋势。',
        noPlan: '暂无仓位建议。',
        decisionThresholds: '阈值：偏买 >= 67，观望 35-66，偏卖 <= 34',
        action: { buy: '买', hold: '观望', sell: '卖' },
        labels: {
          open: '开盘',
          prevClose: '昨收',
          dayHigh: '日内最高',
          dayLow: '日内最低',
          volume: '成交量',
          analystRating: '分析师评级',
          ratingScore: '评级分数',
          targetMean: '目标均价',
          analystMix: '评级分布',
          decisionReference: '买卖参考',
          forwardPE: '远期市盈率',
          peg: 'PEG',
          revenueYoY: '营收同比',
          epsYoY: '每股收益同比',
          debtEquity: '负债/权益',
          freeCashFlow: '自由现金流',
          maStack: '均线 20 / 50 / 200',
          rsi14: 'RSI (14)',
          nextEarnings: '下次财报',
          earningsCountdown: '财报倒计时',
          w52Range: '52周区间',
        },
        legend: { pre: '盘前', regular: '盘中', post: '盘后' },
        rangeButtons: { dayRegular: '当日', dayExtended: '当日+盘前后', d5: '5日', m1: '1月', m3: '3月', y1: '1年', y3: '3年' },
        chart: { noHistory: '暂无历史数据', rangePrefix: '区间 ' },
        analystMixLabels: { strongBuy: '强力买入', buy: '买入', hold: '持有', sell: '卖出', strongSell: '强力卖出' },
        recommendation: {
          strongBuy: '强力买入',
          buy: '买入',
          hold: '持有',
          underperform: '弱于大盘',
          sell: '卖出',
          strongSell: '强力卖出',
          noRating: '暂无评级',
        },
        market: {
          REGULAR: '🟢 盘中交易',
          PRE: '🌅 盘前',
          PREPRE: '🌅 盘前',
          POST: '🌙 盘后',
          POSTPOST: '🌙 盘后',
          CLOSED: '🔴 已收盘'
        },
      },
    };
    const chartRangeLabels = {
      dayRegular: 'Day',
      dayExtended: 'Day + Ext',
      '5d': '5D',
      '1m': '1M',
      '3m': '3M',
      '1y': '1Y',
      '3y': '3Y'
    };
    let selectedRange = '3m';
    let currentSymbol = '${symbol}';
    const initialState = vscode.getState() || {};
    let currentLang = initialState.lang === 'zh' ? 'zh' : 'en';
    let prevPrice = null;
    let latestQuote = null;
    let latestTrendColor = '#1f6feb';
    let latestChartPlot = [];
    let latestWatchlist = [];

    function t() {
      return i18n[currentLang] || i18n.en;
    }

    function fmt(n) { return '$' + Number(n).toFixed(2); }
    function fmtVol(v) {
      if (v >= 1e6) return (v/1e6).toFixed(2) + 'M';
      if (v >= 1e3) return (v/1e3).toFixed(1) + 'K';
      return String(v);
    }
    function fmtRecommendationLabel(value) {
      const normalized = String(value ?? 'n/a').trim().toLowerCase();
      const rec = t().recommendation;
      const labels = {
        strong_buy: rec.strongBuy,
        strongbuy: rec.strongBuy,
        buy: rec.buy,
        hold: rec.hold,
        neutral: rec.hold,
        underperform: rec.underperform,
        sell: rec.sell,
        strong_sell: rec.strongSell,
        strongsell: rec.strongSell,
        'n/a': rec.noRating,
      };
      return labels[normalized] ?? value;
    }
    function fmtDate(timestamp) {
      return new Date(timestamp * 1000).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    }
    function fmtDateTime(timestamp) {
      return new Date(timestamp * 1000).toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    }
    function fmtNumber(value, digits = 2) {
      return typeof value === 'number' && Number.isFinite(value) ? Number(value).toFixed(digits) : '—';
    }
    function fmtPercent(value) {
      return typeof value === 'number' && Number.isFinite(value) ? (value * 100).toFixed(2) + '%' : '—';
    }
    function fmtCurrencyCompact(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        return '—';
      }
      const abs = Math.abs(value);
      if (abs >= 1e12) {
        return '$' + (value / 1e12).toFixed(2) + 'T';
      }
      if (abs >= 1e9) {
        return '$' + (value / 1e9).toFixed(2) + 'B';
      }
      if (abs >= 1e6) {
        return '$' + (value / 1e6).toFixed(2) + 'M';
      }
      return '$' + value.toFixed(0);
    }
    function fmtEarningsCountdown(daysLeft) {
      if (typeof daysLeft !== 'number' || !Number.isFinite(daysLeft)) {
        return '—';
      }
      if (daysLeft < 0) {
        return Math.abs(daysLeft) + t().dayAgo;
      }
      if (daysLeft === 0) {
        return t().dayToday;
      }
      return daysLeft + t().dayLeft;
    }
    function translateDecisionNote(note) {
      const raw = String(note ?? '').trim().replace(/[.。]\s*$/, '');
      if (currentLang !== 'zh') {
        return raw;
      }
      const dict = {
        'Forward PE appears relatively attractive': '远期市盈率估值相对有吸引力',
        'Forward PE is elevated vs typical value zone': '远期市盈率偏高，估值压力较大',
        'PEG below 1 supports growth-at-reasonable-price': 'PEG 小于 1，成长与估值匹配更好',
        'PEG above 2 suggests growth premium risk': 'PEG 大于 2，成长溢价风险偏高',
        'Revenue growth momentum is healthy': '营收增速动能较好',
        'Revenue is contracting year-over-year': '营收同比下滑',
        'EPS growth trend is supportive': 'EPS 增长趋势较好',
        'EPS trend is weakening year-over-year': 'EPS 同比趋势走弱',
        'Debt-to-equity is relatively high': '资产负债结构压力偏高',
        'Free cash flow is negative': '自由现金流为负',
        'Trend stack is bullish (MA20 > MA50 > MA200)': '均线多头排列（MA20 > MA50 > MA200）',
        'Trend stack is bearish (MA20 < MA50 < MA200)': '均线空头排列（MA20 < MA50 < MA200）',
        'RSI indicates a potentially oversold zone': 'RSI 提示可能处于超卖区',
        'RSI indicates a potentially overbought zone': 'RSI 提示可能处于超买区',
        'Earnings event is near; volatility risk is higher': '临近财报，波动风险上升',
      };
      return dict[raw] ?? raw;
    }
    function updateLocalizedTexts() {
      const labels = t().labels;
      const languageToggle = document.getElementById('langToggle');
      const liveLabel = document.getElementById('liveLabel');
      const sourceLabel = document.getElementById('sourceLabel');
      const watchlistTitle = document.querySelector('.watchlist-title');
      const searchInput = document.getElementById('watchlistSearchInput');
      const searchButton = document.querySelector('.watchlist-search-btn');
      const decisionThresholds = document.getElementById('decisionThresholds');
      const updatedAt = document.getElementById('updatedAt');
      if (languageToggle) {
        languageToggle.textContent = t().switchText;
      }
      if (liveLabel) {
        liveLabel.textContent = t().live;
      }
      if (sourceLabel) {
        sourceLabel.textContent = t().source;
      }
      if (watchlistTitle) {
        watchlistTitle.textContent = t().watchlist;
      }
      if (searchInput) {
        searchInput.placeholder = currentLang === 'zh' ? '搜索代码（例如 TSLA）' : 'Search symbol (e.g. TSLA)';
      }
      if (searchButton) {
        searchButton.textContent = currentLang === 'zh' ? '搜索' : 'Go';
      }
      if (decisionThresholds) {
        decisionThresholds.textContent = t().decisionThresholds;
      }
      const setText = (id, text) => {
        const el = document.getElementById(id);
        if (el) {
          el.textContent = text;
        }
      };
      setText('labelOpen', labels.open);
      setText('labelPrevClose', labels.prevClose);
      setText('labelDayHigh', labels.dayHigh);
      setText('labelDayLow', labels.dayLow);
      setText('labelVolume', labels.volume);
      setText('labelAnalystRating', labels.analystRating);
      setText('labelRatingScore', labels.ratingScore);
      setText('labelTargetMean', labels.targetMean);
      setText('labelAnalystMix', labels.analystMix);
      setText('labelDecisionReference', labels.decisionReference);
      setText('labelForwardPE', labels.forwardPE);
      setText('labelPEG', labels.peg);
      setText('labelRevenueYoY', labels.revenueYoY);
      setText('labelEPSYoY', labels.epsYoY);
      setText('labelDebtEquity', labels.debtEquity);
      setText('labelFreeCashFlow', labels.freeCashFlow);
      setText('labelMAStack', labels.maStack);
      setText('labelRSI14', labels.rsi14);
      setText('labelNextEarnings', labels.nextEarnings);
      setText('labelEarningsCountdown', labels.earningsCountdown);
      setText('label52WeekRange', labels.w52Range);
      setText('legendPreText', t().legend.pre);
      setText('legendRegularText', t().legend.regular);
      setText('legendPostText', t().legend.post);
      setText('rangeBtnDayRegular', t().rangeButtons.dayRegular);
      setText('rangeBtnDayExtended', t().rangeButtons.dayExtended);
      setText('rangeBtn5d', t().rangeButtons.d5);
      setText('rangeBtn1m', t().rangeButtons.m1);
      setText('rangeBtn3m', t().rangeButtons.m3);
      setText('rangeBtn1y', t().rangeButtons.y1);
      setText('rangeBtn3y', t().rangeButtons.y3);
      if (updatedAt && !latestQuote) {
        updatedAt.textContent = t().waitingData;
      }
      updateQuickAddButton(latestWatchlist);
    }
    function setLanguage(lang) {
      currentLang = lang === 'zh' ? 'zh' : 'en';
      vscode.setState({ lang: currentLang });
      updateLocalizedTexts();
      updateRangeButtons();
      if (latestQuote) {
        window.dispatchEvent(new MessageEvent('message', {
          data: {
            quote: latestQuote,
            watchlist: latestWatchlist,
            activeSymbol: currentSymbol,
          },
        }));
      }
    }
    function updateChartTitle() {
      const title = document.getElementById('chartTitle');
      if (title) {
        title.textContent = (chartRangeLabels[selectedRange] || '3M') + t().chartTitleSuffix;
      }
    }

    function updateRangeButtons() {
      const buttons = document.querySelectorAll('.chart-range-btn');
      buttons.forEach((button) => {
        const isActive = button.dataset.range === selectedRange;
        button.classList.toggle('active', isActive);
      });
      const legendPre = document.getElementById('legendPre');
      const legendRegular = document.getElementById('legendRegular');
      const legendPost = document.getElementById('legendPost');
      const isDayRegular = selectedRange === 'dayRegular';
      const isDayExtended = selectedRange === 'dayExtended';
      if (legendPre && legendRegular && legendPost) {
        legendPre.classList.toggle('muted', !isDayExtended);
        legendRegular.classList.toggle('muted', !(isDayRegular || isDayExtended));
        legendPost.classList.toggle('muted', !isDayExtended);
      }
      updateChartTitle();
    }

    function renderHistory(history, color, previousClose) {
      const points = Array.isArray(history) ? history.filter(point => typeof point?.close === 'number' && Number.isFinite(point.close)) : [];
      const line = document.getElementById('chartLine');
      const preLine = document.getElementById('chartLinePre');
      const postLine = document.getElementById('chartLinePost');
      const area = document.getElementById('chartArea');
      const prevCloseLine = document.getElementById('chartPrevCloseLine');
      const prevCloseLabel = document.getElementById('chartPrevCloseLabel');
      const hoverLine = document.getElementById('chartHoverLine');
      const hoverDot = document.getElementById('chartHoverDot');
      const startEl = document.getElementById('chartStart');
      const rangeEl = document.getElementById('chartRange');
      const endEl = document.getElementById('chartEnd');
      const deltaEl = document.getElementById('chartDelta');
      const axisStartEl = document.getElementById('chartAxisStart');
      const axisEndEl = document.getElementById('chartAxisEnd');
      const yMaxEl = document.getElementById('chartYMax');
      const yMinEl = document.getElementById('chartYMin');
      const hoverTooltip = document.getElementById('chartHoverTooltip');

      latestChartPlot = [];
      if (hoverLine) { hoverLine.setAttribute('opacity', '0'); }
      if (hoverDot) { hoverDot.setAttribute('opacity', '0'); }
      if (hoverTooltip) { hoverTooltip.style.display = 'none'; }
      if (prevCloseLine) { prevCloseLine.setAttribute('opacity', '0'); }
      if (prevCloseLabel) { prevCloseLabel.setAttribute('opacity', '0'); }

      if (points.length < 2) {
        line.setAttribute('points', '');
        if (preLine) { preLine.setAttribute('points', ''); }
        if (postLine) { postLine.setAttribute('points', ''); }
        area.setAttribute('points', '');
        startEl.textContent = t().chart.noHistory;
        rangeEl.textContent = '—';
        endEl.textContent = '—';
        deltaEl.textContent = '—';
        axisStartEl.textContent = '—';
        axisEndEl.textContent = '—';
        if (yMaxEl) { yMaxEl.textContent = '—'; }
        if (yMinEl) { yMinEl.textContent = '—'; }
        return;
      }

      const closes = points.map(point => point.close);
      const minClose = Math.min(...closes);
      const maxClose = Math.max(...closes);
      const isDayView = selectedRange === 'dayRegular' || selectedRange === 'dayExtended';
      const includePrevClose = isDayView && typeof previousClose === 'number' && Number.isFinite(previousClose);
      const min = includePrevClose ? Math.min(minClose, previousClose) : minClose;
      const max = includePrevClose ? Math.max(maxClose, previousClose) : maxClose;
      const span = max - min || 1;
      const plotted = points.map((point, index) => {
        const x = (index / (points.length - 1)) * 640;
        const y = 160 - ((point.close - min) / span) * 140;
        const plottedPoint = { x, y, close: point.close, timestamp: point.timestamp, session: point.session || 'regular' };
        latestChartPlot.push(plottedPoint);
        return plottedPoint;
      });

      const toPolyline = (list) => list.map((point) => point.x.toFixed(1) + ',' + point.y.toFixed(1)).join(' ');
      const allLine = toPolyline(plotted);
      const regularLine = toPolyline(plotted.filter((point) => point.session === 'regular'));
      const preMarketLine = toPolyline(plotted.filter((point) => point.session === 'pre'));
      const postMarketLine = toPolyline(plotted.filter((point) => point.session === 'post'));
      const isDay = isDayView;
      const first = points[0].close;
      const last = points[points.length - 1].close;
      const diff = last - first;
      const diffPct = first !== 0 ? (diff / first) * 100 : 0;
      const sign = diff >= 0 ? '+' : '';
      const firstDate = fmtDate(points[0].timestamp);
      const lastDate = fmtDate(points[points.length - 1].timestamp);

      line.setAttribute('points', isDay ? regularLine : allLine);
      line.setAttribute('stroke', color);
      if (preLine) {
        preLine.setAttribute('points', isDay ? preMarketLine : '');
      }
      if (postLine) {
        postLine.setAttribute('points', isDay ? postMarketLine : '');
      }
      area.setAttribute('points', allLine);
      area.setAttribute('stroke', color + '33');
      startEl.textContent = firstDate + '  ' + fmt(first);
      rangeEl.textContent = t().chart.rangePrefix + fmt(min) + ' - ' + fmt(max);
      endEl.textContent = lastDate + '  ' + fmt(last);
      deltaEl.textContent = sign + fmt(diff).replace('$', '$') + '  |  ' + sign + diffPct.toFixed(2) + '%';
      deltaEl.style.color = color;
      axisStartEl.textContent = firstDate;
      axisEndEl.textContent = lastDate;
      if (yMaxEl) { yMaxEl.textContent = fmt(max); }
      if (yMinEl) { yMinEl.textContent = fmt(min); }

      if (includePrevClose && prevCloseLine && prevCloseLabel) {
        const yPrev = 160 - ((previousClose - min) / span) * 140;
        const yClamped = Math.min(170, Math.max(10, yPrev));
        prevCloseLine.setAttribute('y1', yClamped.toFixed(1));
        prevCloseLine.setAttribute('y2', yClamped.toFixed(1));
        prevCloseLine.setAttribute('opacity', '1');
        prevCloseLabel.setAttribute('y', (yClamped - 4).toFixed(1));
        prevCloseLabel.textContent = t().prevClose + fmt(previousClose);
        prevCloseLabel.setAttribute('opacity', '1');
      }
    }

    function updateHoverByClientX(clientX) {
      if (!Array.isArray(latestChartPlot) || latestChartPlot.length === 0) {
        return;
      }
      const svg = document.querySelector('.chart-svg');
      const wrap = document.querySelector('.chart-wrap');
      const hoverLine = document.getElementById('chartHoverLine');
      const hoverDot = document.getElementById('chartHoverDot');
      const hoverTooltip = document.getElementById('chartHoverTooltip');
      if (!svg || !wrap || !hoverLine || !hoverDot || !hoverTooltip) {
        return;
      }

      const rect = svg.getBoundingClientRect();
      if (!rect.width || !rect.height) {
        return;
      }

      const xView = ((clientX - rect.left) / rect.width) * 640;
      let nearest = latestChartPlot[0];
      for (const point of latestChartPlot) {
        if (Math.abs(point.x - xView) < Math.abs(nearest.x - xView)) {
          nearest = point;
        }
      }

      hoverLine.setAttribute('x1', nearest.x.toFixed(1));
      hoverLine.setAttribute('x2', nearest.x.toFixed(1));
      hoverLine.setAttribute('opacity', '1');

      hoverDot.setAttribute('cx', nearest.x.toFixed(1));
      hoverDot.setAttribute('cy', nearest.y.toFixed(1));
      hoverDot.setAttribute('opacity', '1');

      hoverTooltip.innerHTML = '<div>' + fmtDateTime(nearest.timestamp) + '</div><div>' + fmt(nearest.close) + '</div>';
      hoverTooltip.style.display = 'block';

      const xPx = (nearest.x / 640) * rect.width;
      const yPx = (nearest.y / 180) * rect.height;
      const left = Math.min(Math.max(8, xPx + 14), rect.width - hoverTooltip.offsetWidth - 8);
      const top = Math.max(8, yPx - hoverTooltip.offsetHeight - 10);
      hoverTooltip.style.left = left + 'px';
      hoverTooltip.style.top = top + 'px';
    }

    function hideChartHover() {
      const hoverLine = document.getElementById('chartHoverLine');
      const hoverDot = document.getElementById('chartHoverDot');
      const hoverTooltip = document.getElementById('chartHoverTooltip');
      if (hoverLine) { hoverLine.setAttribute('opacity', '0'); }
      if (hoverDot) { hoverDot.setAttribute('opacity', '0'); }
      if (hoverTooltip) { hoverTooltip.style.display = 'none'; }
    }

    function renderSelectedHistory(q, color) {
      const allHistory = q?.historyByRange || {};
      let selectedHistory;
      if (selectedRange === 'dayRegular') {
        const dayHistory = allHistory.day || [];
        selectedHistory = dayHistory.filter((point) => point.session === 'regular');
      } else if (selectedRange === 'dayExtended') {
        selectedHistory = allHistory.day || [];
      } else {
        selectedHistory = allHistory[selectedRange] || [];
      }
      renderHistory(selectedHistory, color, q?.previousClose);
    }

    function renderWatchlist(symbols, activeSymbol) {
      const host = document.getElementById('watchlist');
      if (!host) {
        return;
      }

      host.innerHTML = '';
      if (!Array.isArray(symbols) || symbols.length === 0) {
        host.innerHTML = '<div class="watchlist-empty">' + t().noSymbols + '</div>';
        return;
      }

      symbols.forEach((symbol) => {
        const item = document.createElement('div');
        item.className = 'watchlist-item' + (symbol === activeSymbol ? ' active' : '');

        const label = document.createElement('span');
        label.className = 'watchlist-symbol';
        label.textContent = symbol;

        const removeButton = document.createElement('button');
        removeButton.className = 'watchlist-remove';
        removeButton.type = 'button';
        removeButton.textContent = '×';
        removeButton.title = t().removeFromWatchlist;
        removeButton.addEventListener('click', (event) => {
          event.stopPropagation();
          vscode.postMessage({ type: 'removeSymbol', symbol });
        });

        item.addEventListener('click', () => {
          vscode.postMessage({ type: 'selectSymbol', symbol });
        });

        item.appendChild(label);
        item.appendChild(removeButton);
        host.appendChild(item);
      });
    }

    function updateQuickAddButton(symbols) {
      const button = document.getElementById('quickAddWatchlist');
      if (!button) {
        return;
      }
      const inWatchlist = Array.isArray(symbols) && symbols.includes(currentSymbol);
      button.textContent = inWatchlist ? t().inWatchlist : t().quickAdd;
      button.disabled = inWatchlist;
    }

    const quickAddButton = document.getElementById('quickAddWatchlist');
    if (quickAddButton) {
      quickAddButton.addEventListener('click', () => {
        vscode.postMessage({ type: 'addCurrentSymbol', symbol: currentSymbol });
      });
    }

    const searchForm = document.getElementById('watchlistSearch');
    const searchInput = document.getElementById('watchlistSearchInput');
    if (searchForm && searchInput) {
      searchForm.addEventListener('submit', (event) => {
        event.preventDefault();
        const symbol = String(searchInput.value || '').trim().toUpperCase();
        if (!symbol) {
          return;
        }
        vscode.postMessage({ type: 'searchSymbol', symbol });
      });
    }

    const langToggleButton = document.getElementById('langToggle');
    if (langToggleButton) {
      langToggleButton.addEventListener('click', () => {
        setLanguage(currentLang === 'zh' ? 'en' : 'zh');
      });
    }

    const rangeButtons = document.querySelectorAll('.chart-range-btn');
    rangeButtons.forEach((button) => {
      button.addEventListener('click', () => {
        selectedRange = button.dataset.range || '3m';
        updateRangeButtons();
        if (latestQuote) {
          renderSelectedHistory(latestQuote, latestTrendColor);
        }
      });
    });
    updateRangeButtons();
    updateLocalizedTexts();

    const chartSvg = document.querySelector('.chart-svg');
    if (chartSvg) {
      chartSvg.addEventListener('mousemove', (event) => {
        updateHoverByClientX(event.clientX);
      });
      chartSvg.addEventListener('mouseleave', () => {
        hideChartHover();
      });
    }

    vscode.postMessage({ type: 'ready' });

    window.addEventListener('message', e => {
      const payload = e.data;
      if (!payload || payload.type === 'error') {
        document.getElementById('updatedAt').textContent = t().fetchFailed;
        return;
      }

      if (payload.type === 'watchlist') {
        latestWatchlist = payload.watchlist ?? [];
        renderWatchlist(latestWatchlist, payload.activeSymbol ?? '${symbol}');
        updateQuickAddButton(latestWatchlist);
        return;
      }

      const q = payload.quote ?? payload;
      currentSymbol = q.symbol;
      latestQuote = q;
      latestWatchlist = payload.watchlist ?? [];
      renderWatchlist(latestWatchlist, payload.activeSymbol ?? q.symbol);
      updateQuickAddButton(latestWatchlist);

      const isUp = q.change >= 0;
      const sign = isUp ? '+' : '';
      const arrow = isUp ? '▲' : '▼';
      const trendColor = isUp ? '#22c55e' : '#ef4444';
      const trendBg   = isUp ? '#052e16' : '#2d1117';
      latestTrendColor = trendColor;

      // Flash price on change
      if (prevPrice !== null && prevPrice !== q.price) {
        const priceEl = document.getElementById('price');
        priceEl.classList.remove('flash-up', 'flash-down');
        void priceEl.offsetWidth;
        priceEl.classList.add(q.price > prevPrice ? 'flash-up' : 'flash-down');
      }
      prevPrice = q.price;

      document.getElementById('longName').textContent = q.longName;
      document.getElementById('ticker').textContent = q.symbol;
      document.getElementById('marketState').textContent = t().market[q.marketState] ?? q.marketState;
      document.getElementById('priceVal').textContent = Number(q.price).toFixed(2);
      const badge = document.getElementById('changeBadge');
      badge.textContent = arrow + ' ' + sign + '$' + Number(q.change).toFixed(2) + '  |  ' + sign + Number(q.changePercent).toFixed(2) + '%';
      badge.style.background = trendBg;
      badge.style.color = trendColor;
      badge.style.border = '1px solid ' + trendColor + '33';
      document.getElementById('open').textContent     = fmt(q.open);
      document.getElementById('prevClose').textContent = fmt(q.previousClose);
      document.getElementById('dayHigh').textContent  = fmt(q.dayHigh);
      document.getElementById('dayLow').textContent   = fmt(q.dayLow);
      document.getElementById('volume').textContent   = fmtVol(q.volume);
      document.getElementById('recommendationKey').textContent = fmtRecommendationLabel(q.recommendationKey);
      document.getElementById('recommendationMean').textContent = q.recommendationMean !== null ? Number(q.recommendationMean).toFixed(2) + ' / 5.00' : '—';
      document.getElementById('targetMeanPrice').textContent = q.targetMeanPrice !== null ? fmt(q.targetMeanPrice) : '—';
      const mixLabels = t().analystMixLabels;
      document.getElementById('analystMix').textContent = mixLabels.strongBuy + ' ' + (q.analystRatings?.strongBuy ?? 0) +
        '  |  ' + mixLabels.buy + ' ' + (q.analystRatings?.buy ?? 0) +
        '  |  ' + mixLabels.hold + ' ' + (q.analystRatings?.hold ?? 0) +
        '  |  ' + mixLabels.sell + ' ' + (q.analystRatings?.sell ?? 0) +
        '  |  ' + mixLabels.strongSell + ' ' + (q.analystRatings?.strongSell ?? 0);
      document.getElementById('forwardPE').textContent = fmtNumber(q.forwardPE);
      document.getElementById('pegRatio').textContent = fmtNumber(q.pegRatio);
      document.getElementById('revenueGrowthYoY').textContent = fmtPercent(q.revenueGrowthYoY);
      document.getElementById('epsGrowthYoY').textContent = fmtPercent(q.epsGrowthYoY);
      document.getElementById('debtToEquity').textContent = fmtNumber(q.debtToEquity, 1);
      document.getElementById('freeCashFlow').textContent = fmtCurrencyCompact(q.freeCashFlow);
      document.getElementById('maStack').textContent = fmtNumber(q.ma20) + ' / ' + fmtNumber(q.ma50) + ' / ' + fmtNumber(q.ma200);
      document.getElementById('rsi14').textContent = fmtNumber(q.rsi14, 1);
      document.getElementById('earningsDate').textContent = q.earningsDate ? new Date(q.earningsDate).toLocaleDateString() : '—';
      document.getElementById('earningsCountdown').textContent = fmtEarningsCountdown(q.earningsDaysLeft);

      const scoreEl = document.getElementById('decisionScore');
      const signalEl = document.getElementById('decisionSignal');
      const notesEl = document.getElementById('decisionNotes');
      const planEl = document.getElementById('decisionPlan');
      const planSubEl = document.getElementById('decisionPlanSub');
      scoreEl.textContent = String(q.decisionScore ?? '—');
      const actionLabel = q.decisionSignal === 'Buy Bias'
        ? t().action.buy
        : q.decisionSignal === 'Reduce Risk'
          ? t().action.sell
          : t().action.hold;
      signalEl.textContent = actionLabel;
      if (q.decisionSignal === 'Buy Bias') {
        signalEl.style.color = '#22c55e';
        signalEl.style.borderColor = '#22c55e55';
        signalEl.style.background = '#052e16';
      } else if (q.decisionSignal === 'Reduce Risk') {
        signalEl.style.color = '#ef4444';
        signalEl.style.borderColor = '#ef444455';
        signalEl.style.background = '#2d1117';
      } else {
        signalEl.style.color = '#f59e0b';
        signalEl.style.borderColor = '#f59e0b55';
        signalEl.style.background = '#27190a';
      }
      const notes = Array.isArray(q.decisionNotes) ? q.decisionNotes : [];
      const shortReasons = notes
        .slice(0, 2)
        .map((note) => translateDecisionNote(note))
        .join(currentLang === 'zh' ? '；' : '; ');
      notesEl.textContent = shortReasons
        ? (currentLang === 'zh' ? actionLabel + '：' + shortReasons + '。' : actionLabel + ': ' + shortReasons + '.')
        : (currentLang === 'zh' ? actionLabel + '：' + t().noClearSignal : actionLabel + ': ' + t().noClearSignal);

      if (q.simpleAction === 'Buy') {
        planEl.textContent = currentLang === 'zh'
          ? ('模型建议：买入约 $' + Number(q.suggestedBuyAmount || 0).toFixed(0) + '（约 ' + Number(q.suggestedBuyShares || 0) + ' 股，买入价约 $' + Number(q.suggestedBuyPrice || 0).toFixed(2) + '）')
          : ('Model plan: Buy about $' + Number(q.suggestedBuyAmount || 0).toFixed(0) + ' (~' + Number(q.suggestedBuyShares || 0) + ' shares near $' + Number(q.suggestedBuyPrice || 0).toFixed(2) + ')');
      } else if (q.simpleAction === 'Sell') {
        planEl.textContent = currentLang === 'zh'
          ? ('模型建议：卖出约 $' + Number(q.suggestedSellAmount || 0).toFixed(0) + '（约 ' + Number(q.suggestedSellShares || 0) + ' 股，卖出价约 $' + Number(q.suggestedSellPrice || 0).toFixed(2) + '）')
          : ('Model plan: Sell about $' + Number(q.suggestedSellAmount || 0).toFixed(0) + ' (~' + Number(q.suggestedSellShares || 0) + ' shares near $' + Number(q.suggestedSellPrice || 0).toFixed(2) + ')');
      } else {
        planEl.textContent = currentLang === 'zh'
          ? ('模型建议：观望，暂不加仓减仓（置信度 ' + Number(q.simpleConfidence || 0) + '%）')
          : ('Model plan: Hold, no size change now (confidence ' + Number(q.simpleConfidence || 0) + '%)');
      }

      planSubEl.textContent = currentLang === 'zh'
        ? ('仓位控制：当前 ' + Number(q.currentPositionPercent || 0).toFixed(1) + '% → 目标 ' + Number(q.targetPositionPercent || 0).toFixed(1) + '%；止盈/止损：$' + Number(q.suggestedTakeProfitPrice || 0).toFixed(2) + ' / $' + Number(q.suggestedStopLossPrice || 0).toFixed(2))
        : ('Position control: now ' + Number(q.currentPositionPercent || 0).toFixed(1) + '% -> target ' + Number(q.targetPositionPercent || 0).toFixed(1) + '%; TP/SL: $' + Number(q.suggestedTakeProfitPrice || 0).toFixed(2) + ' / $' + Number(q.suggestedStopLossPrice || 0).toFixed(2));
      renderSelectedHistory(q, trendColor);
      document.getElementById('w52low').textContent   = (currentLang === 'zh' ? '低: ' : 'Low: ') + fmt(q.fiftyTwoWeekLow);
      document.getElementById('w52high').textContent  = (currentLang === 'zh' ? '高: ' : 'High: ') + fmt(q.fiftyTwoWeekHigh);
      document.getElementById('w52cur').textContent   = fmt(q.price);
      const pct = Math.min(100, Math.max(0, ((q.price - q.fiftyTwoWeekLow) / (q.fiftyTwoWeekHigh - q.fiftyTwoWeekLow || 1)) * 100));
      document.getElementById('rangeBar').style.width = pct.toFixed(1) + '%';
      document.getElementById('rangeBar').style.background = trendColor;
      document.getElementById('updatedAt').textContent = new Date(q.timestamp).toLocaleTimeString();
    });
  </script>
</body>
</html>`;
}

function toLivePanelQuoteMessage(quote: StockQuote): LivePanelQuoteMessage {
  return {
    type: 'quote',
    quote,
    watchlist: [...watchlistSymbols],
    activeSymbol,
  };
}

function toLivePanelWatchlistMessage(): LivePanelWatchlistMessage {
  return {
    type: 'watchlist',
    watchlist: [...watchlistSymbols],
    activeSymbol,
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
  await persistWatchlist(false);
  syncLivePanelWatchlist();
  return true;
}

async function removeWatchlistSymbolByValue(symbol: string): Promise<boolean> {
  const normalized = symbol.trim().toUpperCase();
  if (!watchlistSymbols.includes(normalized)) {
    return false;
  }
  if (watchlistSymbols.length <= 1) {
    vscode.window.showWarningMessage('Watchlist must keep at least one symbol.');
    return false;
  }

  const removingActive = normalized === activeSymbol;
  const nextWatchlist = watchlistSymbols.filter((item) => item !== normalized);
  setWatchlistSymbols(nextWatchlist);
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
      livePanel.title = `${quote.symbol} — ${quote.longName}`;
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
  createOrReuseLivePanel(symbol, lastQuote, `${symbol} — Live`);
}

function showSearchResultPanel(q: StockQuote) {
  createOrReuseLivePanel(q.symbol, q, `${q.symbol} — ${q.longName}`);
}

async function showWatchlistManager() {
  const action = await vscode.window.showQuickPick(
    [
      { label: '$(add) Add Symbol', value: 'add' },
      { label: '$(trash) Remove Symbol', value: 'remove' },
      { label: '$(arrow-swap) Set Active Symbol', value: 'active' },
      { label: '$(list-ordered) Show Watchlist', value: 'show' },
    ],
    {
      title: 'Stock Watchlist',
      placeHolder: 'Choose a watchlist action',
    }
  );

  if (!action) {
    return;
  }

  if (action.value === 'show') {
    vscode.window.showInformationMessage(`Watchlist: ${watchlistSymbols.join(', ')}`);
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
        return `${symbol} is already in watchlist`;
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
  if (watchlistSymbols.length <= 1) {
    vscode.window.showWarningMessage('Watchlist must keep at least one symbol.');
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
  vscode.window.showInformationMessage(`Watchlist: ${watchlistSymbols.join(', ')}`);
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

  // Main stock status bar item (click → detail)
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
    vscode.commands.registerCommand('stockTracker.watchlist.next', async () => {
      moveToNextWatchlistSymbol();
      await refreshStock({ advanceAfterSuccess: false });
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

