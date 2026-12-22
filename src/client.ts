/**
 * FlashAlpha Historical API client.
 *
 * Point-in-time replay of every live FlashAlpha analytics endpoint. Every
 * analytics method takes a required `at` value — string, `Date`, or epoch
 * millis — and returns the same response shape as the live API at that
 * moment in history.
 *
 * Base URL: https://historical.flashalpha.com
 *
 * Requires Node.js 18+ (uses built-in fetch).
 */

import {
  AuthenticationError,
  FlashAlphaHistoricalError,
  InsufficientDataError,
  InvalidAtError,
  NoCoverageError,
  NoDataError,
  RateLimitError,
  ServerError,
  SymbolNotFoundError,
  TierRestrictedError,
} from './errors';
import type {
  AdvVolatilityResponse,
  ChexResponse,
  DexResponse,
  ExposureLevelsResponse,
  ExposureSummaryResponse,
  GexResponse,
  MaxPainResponse,
  NarrativeResponse,
  StockSummaryResponse,
  SurfaceResponse,
  TickersResponse,
  VexResponse,
  VolatilityResponse,
  SellWindowResponse,
  VrpResponse,
  ZeroDteResponse,
  ExpiryImpactResponse,
  StrikeDependencyResponse,
} from './types';

export const BASE_URL = 'https://historical.flashalpha.com';
const DEFAULT_TIMEOUT = 60_000;

/** A point-in-time `at` value. ET wall-clock — do NOT shift by UTC offset. */
export type AtLike = string | Date;

/** URL-escape a single path segment. */
const _seg = (s: string): string => encodeURIComponent(s);

const _pad = (n: number): string => (n < 10 ? `0${n}` : String(n));

/**
 * Coerce an `at` value to the ET wall-clock string the API expects.
 *
 * Strings pass through unchanged. `Date` objects are formatted as
 * `yyyy-MM-ddTHH:mm:ss` using the date's *local* clock — the convention is
 * "ET wall-clock", so callers building `Date` objects should construct them
 * in the ET frame they want to query (e.g. `new Date('2026-03-05T15:30:00')`
 * with the runtime in ET, or use a string directly).
 */
export function formatAt(at: AtLike): string {
  if (typeof at === 'string') return at;
  if (at instanceof Date) {
    return (
      `${at.getFullYear()}-${_pad(at.getMonth() + 1)}-${_pad(at.getDate())}` +
      `T${_pad(at.getHours())}:${_pad(at.getMinutes())}:${_pad(at.getSeconds())}`
    );
  }
  throw new TypeError(`\`at\` must be a string or Date — got ${typeof at}`);
}

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export interface FlashAlphaHistoricalOptions {
  /** Override the API base URL (useful for testing). */
  baseUrl?: string;
  /** Request timeout in milliseconds. Default: 60000. */
  timeout?: number;
  /** Override the fetch implementation (useful for testing). */
  fetch?: FetchFn;
}

// ── parameter option shapes ──────────────────────────────────────────────────

export interface AtOptions {
  at: AtLike;
}

export interface TickersOptions {
  symbol?: string;
}

export interface OptionQuoteOptions extends AtOptions {
  expiry?: string;
  strike?: number;
  type?: string;
}

export interface ExposureWithExpirationOptions extends AtOptions {
  expiration?: string;
}

export interface GexOptions extends AtOptions {
  expiration?: string;
  minOi?: number;
}

export interface ZeroDteOptions extends AtOptions {
  strikeRange?: number;
}

export interface MaxPainOptions extends AtOptions {
  expiration?: string;
}

export interface ExpiryImpactOptions extends AtOptions {
  /**
   * `yyyy-MM-dd`; must be one of `available_expiries`. Defaults to the nearest active
   * eligible expiry.
   */
  expiry?: string;
  /**
   * 1-20, default 5. Rows in `impact.largest_gross_reductions` and
   * `impact.strongest_remaining_concentrations`. Totals and `strikes` always use the
   * full eligible chain.
   */
  limit?: number;
}

export interface StrikeDependencyOptions extends AtOptions {
  /** Exact listed strike, positive. The request is never snapped to a nearby strike. */
  strike: number;
}

// ── client ────────────────────────────────────────────────────────────────────

export class FlashAlphaHistorical {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeout: number;
  private readonly fetchImpl: FetchFn;

  constructor(apiKey: string, options: FlashAlphaHistoricalOptions = {}) {
    if (!apiKey) {
      throw new Error('apiKey is required');
    }
    this.apiKey = apiKey;
    this.baseUrl = (options.baseUrl ?? BASE_URL).replace(/\/+$/, '');
    this.timeout = options.timeout ?? DEFAULT_TIMEOUT;
    this.fetchImpl = options.fetch ?? (globalThis.fetch as FetchFn);
  }

  // ── internal ───────────────────────────────────────────────────────────────

  private buildUrl(
    path: string,
    params?: Record<string, string | number | undefined>,
  ): string {
    const url = new URL(`${this.baseUrl}${path}`);
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null) {
          url.searchParams.set(key, String(value));
        }
      }
    }
    return url.toString();
  }

  private async _get(
    path: string,
    params?: Record<string, string | number | undefined>,
  ): Promise<unknown> {
    const url = this.buildUrl(path, params);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeout);

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: 'GET',
        headers: {
          'X-Api-Key': this.apiKey,
          Accept: 'application/json',
        },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    return this._handle(response);
  }

  private async _handle(response: Response): Promise<unknown> {
    const status = response.status;
    if (status === 200) {
      return response.json();
    }

    const rawText = await response.text();
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      body = { detail: rawText };
    }

    const code = body['error'] as string | undefined;
    const msg = String(body['message'] ?? body['detail'] ?? `HTTP ${status}`);

    if (status === 400) {
      if (code === 'invalid_at') throw new InvalidAtError(msg, 400, body);
      throw new FlashAlphaHistoricalError(msg, 400, body);
    }
    if (status === 401) throw new AuthenticationError(msg, 401, body);
    if (status === 403) {
      throw new TierRestrictedError(
        msg,
        403,
        body,
        body['current_plan'] as string | undefined,
        body['required_plan'] as string | undefined,
      );
    }
    if (status === 404) {
      if (code === 'no_coverage') throw new NoCoverageError(msg, 404, body);
      if (code === 'symbol_not_found')
        throw new SymbolNotFoundError(msg, 404, body);
      if (code === 'insufficient_data')
        throw new InsufficientDataError(msg, 404, body);
      // Treat all remaining 404s (including bare `{error: "<text>"}` from
      // optionquote) as no_data — they all mean "this minute has no row".
      throw new NoDataError(msg, 404, body);
    }
    if (status === 429) {
      const retryAfterHeader = response.headers.get('Retry-After');
      const retryAfter = retryAfterHeader
        ? parseInt(retryAfterHeader, 10) || undefined
        : undefined;
      throw new RateLimitError(msg, 429, body, retryAfter);
    }
    if (status >= 500) throw new ServerError(msg, status, body);

    throw new FlashAlphaHistoricalError(msg, status, body);
  }

  // ── Coverage & Support ──────────────────────────────────────────────────────

  /**
   * List symbols with historical coverage. With `symbol`, returns one
   * coverage object; throws `NoCoverageError` if the symbol isn't in
   * the historical dataset.
   *
   * NOTE: the historical `/v1/tickers` returns a list-of-objects shape
   * (`{ count, tickers: [{ symbol, ... }, ...] }`) when no symbol is
   * passed, and a single coverage object when one is. The shared
   * `TickersResponse` interface mirrors the live API's flat
   * `{ tickers: string[], count }` shape — keeping the typed return
   * here lines up consumer code that talks to both packages, but
   * historical callers will typically `as unknown as <shape>` to
   * surface the richer historical fields.
   */
  async tickers(options: TickersOptions = {}): Promise<TickersResponse> {
    const params = options.symbol ? { symbol: options.symbol } : undefined;
    return this._get('/v1/tickers', params) as Promise<TickersResponse>;
  }

  // ── Market Data ─────────────────────────────────────────────────────────────

  async stockQuote(ticker: string, options: AtOptions): Promise<unknown> {
    return this._get(`/v1/stockquote/${_seg(ticker)}`, {
      at: formatAt(options.at),
    });
  }

  /**
   * Option quote(s) + greeks + OI. With all three filters → single object;
   * otherwise → array. `bidSize` / `askSize` / `volume` always 0 (minute
   * table has no sizes); `svi_vol` always null in backtest mode.
   */
  async optionQuote(
    ticker: string,
    options: OptionQuoteOptions,
  ): Promise<unknown> {
    const params: Record<string, string | number | undefined> = {
      at: formatAt(options.at),
    };
    if (options.expiry) params['expiry'] = options.expiry;
    if (options.strike !== undefined) params['strike'] = options.strike;
    if (options.type) params['type'] = options.type;
    return this._get(`/v1/optionquote/${_seg(ticker)}`, params);
  }

  /** 50×50 IV surface grid. Throws `InsufficientDataError` on sparse days. */
  async surface(symbol: string, options: AtOptions): Promise<SurfaceResponse> {
    return this._get(`/v1/surface/${_seg(symbol)}`, {
      at: formatAt(options.at),
    }) as Promise<SurfaceResponse>;
  }

  // ── Exposure Analytics ──────────────────────────────────────────────────────

  async gex(symbol: string, options: GexOptions): Promise<GexResponse> {
    const params: Record<string, string | number | undefined> = {
      at: formatAt(options.at),
    };
    if (options.expiration) params['expiration'] = options.expiration;
    if (options.minOi !== undefined) params['min_oi'] = options.minOi;
    return this._get(`/v1/exposure/gex/${_seg(symbol)}`, params) as Promise<GexResponse>;
  }

  async dex(
    symbol: string,
    options: ExposureWithExpirationOptions,
  ): Promise<DexResponse> {
    const params: Record<string, string | number | undefined> = {
      at: formatAt(options.at),
    };
    if (options.expiration) params['expiration'] = options.expiration;
    return this._get(`/v1/exposure/dex/${_seg(symbol)}`, params) as Promise<DexResponse>;
  }

  async vex(
    symbol: string,
    options: ExposureWithExpirationOptions,
  ): Promise<VexResponse> {
    const params: Record<string, string | number | undefined> = {
      at: formatAt(options.at),
    };
    if (options.expiration) params['expiration'] = options.expiration;
    return this._get(`/v1/exposure/vex/${_seg(symbol)}`, params) as Promise<VexResponse>;
  }

  async chex(
    symbol: string,
    options: ExposureWithExpirationOptions,
  ): Promise<ChexResponse> {
    const params: Record<string, string | number | undefined> = {
      at: formatAt(options.at),
    };
    if (options.expiration) params['expiration'] = options.expiration;
    return this._get(`/v1/exposure/chex/${_seg(symbol)}`, params) as Promise<ChexResponse>;
  }

  async exposureSummary(symbol: string, options: AtOptions): Promise<ExposureSummaryResponse> {
    return this._get(`/v1/exposure/summary/${_seg(symbol)}`, {
      at: formatAt(options.at),
    }) as Promise<ExposureSummaryResponse>;
  }

  async exposureLevels(symbol: string, options: AtOptions): Promise<ExposureLevelsResponse> {
    return this._get(`/v1/exposure/levels/${_seg(symbol)}`, {
      at: formatAt(options.at),
    }) as Promise<ExposureLevelsResponse>;
  }

  async narrative(symbol: string, options: AtOptions): Promise<NarrativeResponse> {
    return this._get(`/v1/exposure/narrative/${_seg(symbol)}`, {
      at: formatAt(options.at),
    }) as Promise<NarrativeResponse>;
  }

  /**
   * 0DTE-specific analytics. `time_to_close_hours` is computed from `at` vs
   * 16:00 ET so intraday theta / greek-acceleration values are
   * minute-accurate. Note: intraday 0DTE greeks may arrive as 0 / null for
   * very-near-expiry contracts at minute resolution.
   */
  async zeroDte(symbol: string, options: ZeroDteOptions): Promise<ZeroDteResponse> {
    const params: Record<string, string | number | undefined> = {
      at: formatAt(options.at),
    };
    if (options.strikeRange !== undefined)
      params['strike_range'] = options.strikeRange;
    return this._get(`/v1/exposure/zero-dte/${_seg(symbol)}`, params) as Promise<ZeroDteResponse>;
  }

  /**
   * Compares the current SPY or QQQ gamma distribution with the same captured inputs
   * after excluding one expiry. Spot, Greeks and open interest are held fixed, so this
   * measures how much of today's concentration depends on one maturity. It is not a
   * forecast of post-expiry prices, dealer hedging or the next session's chain.
   *
   * `expiry` (yyyy-MM-dd, optional) defaults to the nearest active eligible expiry and
   * must be one of `available_expiries`. `limit` (1-20, default 5) sets the rows in
   * `impact.largest_gross_reductions` and `impact.strongest_remaining_concentrations`;
   * totals and `strikes` always use the full eligible chain.
   *
   * Replays the same calculation at `at` on historical.flashalpha.com. A date-only `at`
   * uses 15:55 ET. Results are model reconstructions from archived quotes; original
   * publication and OI revision times are unverified. Requires Growth or higher
   * (Growth: the last 12 months; Alpha: the full archive). Other symbols return 422
   * `unsupported_symbol`.
   */
  async expiryImpact(symbol: string, options: ExpiryImpactOptions): Promise<ExpiryImpactResponse> {
    const params: Record<string, string | number | undefined> = {
      at: formatAt(options.at),
    };
    if (options.expiry) params['expiry'] = options.expiry;
    if (options.limit !== undefined) params['limit'] = options.limit;
    return this._get(`/v1/exposure/expiry-impact/${_seg(symbol)}`, params) as Promise<ExpiryImpactResponse>;
  }

  /**
   * Attributes the gamma at one exact observed SPY or QQQ strike to its expiries: does
   * the level depend on a single maturity? It reports concentration at that strike, not
   * a support/resistance probability. `strike` is required and must be an exact listed
   * strike; the request is never snapped to a nearby strike (404 `strike_not_found`).
   *
   * Replays the same calculation at `at` on historical.flashalpha.com. A date-only `at`
   * uses 15:55 ET. Results are model reconstructions from archived quotes; original
   * publication and OI revision times are unverified. Requires Growth or higher
   * (Growth: the last 12 months; Alpha: the full archive). Other symbols return 422
   * `unsupported_symbol`.
   */
  async strikeDependency(
    symbol: string,
    options: StrikeDependencyOptions,
  ): Promise<StrikeDependencyResponse> {
    return this._get(`/v1/exposure/strike-dependency/${_seg(symbol)}`, {
      at: formatAt(options.at),
      strike: options.strike,
    }) as Promise<StrikeDependencyResponse>;
  }

  // ── Max Pain ────────────────────────────────────────────────────────────────

  async maxPain(symbol: string, options: MaxPainOptions): Promise<MaxPainResponse> {
    const params: Record<string, string | number | undefined> = {
      at: formatAt(options.at),
    };
    if (options.expiration) params['expiration'] = options.expiration;
    return this._get(`/v1/maxpain/${_seg(symbol)}`, params) as Promise<MaxPainResponse>;
  }

  // ── Stock Summary (composite) ──────────────────────────────────────────────

  async stockSummary(symbol: string, options: AtOptions): Promise<StockSummaryResponse> {
    return this._get(`/v1/stock/${_seg(symbol)}/summary`, {
      at: formatAt(options.at),
    }) as Promise<StockSummaryResponse>;
  }

  // ── Volatility ──────────────────────────────────────────────────────────────

  async volatility(symbol: string, options: AtOptions): Promise<VolatilityResponse> {
    return this._get(`/v1/volatility/${_seg(symbol)}`, {
      at: formatAt(options.at),
    }) as Promise<VolatilityResponse>;
  }

  async advVolatility(symbol: string, options: AtOptions): Promise<AdvVolatilityResponse> {
    return this._get(`/v1/adv_volatility/${_seg(symbol)}`, {
      at: formatAt(options.at),
    }) as Promise<AdvVolatilityResponse>;
  }

  // ── VRP ─────────────────────────────────────────────────────────────────────

  /**
   * Variance Risk Premium dashboard. Percentile / z-score history is
   * date-bounded — only snapshots dated strictly before `at` are included,
   * so percentiles reflect what was knowable at that moment (no future
   * leakage).
   */
  async vrp(symbol: string, options: AtOptions): Promise<VrpResponse> {
    return this._get(`/v1/vrp/${_seg(symbol)}`, {
      at: formatAt(options.at),
    }) as Promise<VrpResponse>;
  }

  // ── sell-window (own response shape) ──────────────────────────────────────

  /**
   * Replay sell-window: should you have sold options that session? Returns the answer
   * for any session since 2018, with strikes from the archive chain at `at`. The
   * backtests entered at 09:35 ET, so `at: '<session>T09:35:00'` returns the backtest's
   * entry strikes. The session switches at the close: a date-only `at` reads 16:00 ET
   * and returns the answer for the next session. SPY, QQQ and IWM; any other symbol
   * returns every window as `unavailable`. Requires Growth+ (Growth: the last 12
   * months; Alpha: any session since 2018).
   *
   * Docs: https://flashalpha.com/docs/historical-sell-window
   */
  async sellWindow(symbol: string, options: AtOptions): Promise<SellWindowResponse> {
    return this._get(`/v1/strategies/sell-window/${_seg(symbol)}`, {
      at: formatAt(options.at),
    }) as Promise<SellWindowResponse>;
  }
}
