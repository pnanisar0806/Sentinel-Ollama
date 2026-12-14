import { readFile } from 'node:fs/promises';
import type { McpClient } from './mcp-client.js';
import type { Source, SourceRow } from './types.js';
import { rupees, type Paise } from '../money/paise.js';
import type { Account, InstrumentSeed } from '../seed/seed-data.js';

interface SnapshotRow {
  instrumentId: string;
  kind: InstrumentSeed['kind'];
  name: string;
  currency: 'INR' | 'USD';
  issuer?: string;
  quantity: number;
  valueInr: number;
  /** null or 0 both mean "INDmoney does not know" — Zerodha-linked rows lack cost. */
  avgCostInr: number | null;
}

/**
 * INDmoney's MCP is read-only (good) but authenticates with OAuth 2.1 + PKCE
 * behind OTP + MPIN, which no unattended runner can complete. Phase 0 therefore
 * reads an owner-refreshed snapshot file; staleness (Task 12) nags when it ages.
 * RemoteIndmoneySource implements the same `Source` interface for live MCP access.
 */
export class FileIndmoneySource implements Source {
  readonly name = 'indmoney';
  constructor(private readonly path: string) {}

  async fetch(): Promise<{ rows: SourceRow[]; asOf: string }> {
    let raw: string;
    try {
      raw = await readFile(this.path, 'utf8');
    } catch {
      throw new Error(
        `INDmoney snapshot not found at ${this.path}. Refresh it before syncing — ` +
        `Sentinel will not silently report a portfolio it cannot see.`,
      );
    }

    const parsed = JSON.parse(raw) as { asOf: string; holdings: SnapshotRow[] };
    const rows = parsed.holdings.map((h): SourceRow => ({
      instrumentId: h.instrumentId,
      account: 'indmoney',
      quantity: h.quantity,
      valuePaise: rupees(h.valueInr),
      avgCostPaise: h.avgCostInr ? rupees(h.avgCostInr) : null,
      instrument: {
        id: h.instrumentId, kind: h.kind, name: h.name,
        currency: h.currency, ...(h.issuer ? { issuer: h.issuer } : {}),
        canonicalId: resolveCanonicalId(h.instrumentId),
      },
    }));
    return { rows, asOf: parsed.asOf };
  }
}

/**
 * One row of `networth_holdings`. Field names are from a real capture, not the
 * plan's sketch: the payload says `investment` / `market_value` / `invested_amount`
 * / `investment_code`, and carries no issuer at all.
 */
interface RemoteHolding {
  investment_code?: string;
  investment?: string;
  asset_type?: string;
  /** A number, or the literal string 'unknown' - every IND_STOCK row is 'unknown'. */
  invested_amount?: number | string | null;
  market_value?: number;
  total_units?: number;
  /** Where the holding actually custodies: 'Zerodha', 'Groww', 'INDmoney', '' … */
  broker?: string;
}

/** The tool answers per asset class; there is no all-assets call. */
export const ASSET_TYPES = ['IND_STOCK', 'MF', 'US_STOCK', 'BOND', 'EPF', 'SA'] as const;

/**
 * Scopes a stored INDmoney token may carry. Sentinel REQUESTS `portfolio:read` only, but
 * INDmoney's consent page sometimes grants `insights:write` unasked (2026-11-12, 2026-12-14).
 * Owner accepted it (2026-12-14): it lets a client save analysis notes to INDmoney, not
 * place or change orders, and the `allowedTools` list in sync.ts still names read tools
 * only, so Sentinel never calls a write tool with it. Any other extra scope is refused.
 */
export const INDMONEY_ACCEPTED_SCOPES = ['portfolio:read', 'insights:write'] as const;

/**
 * Keyed on the `asset_type` each ROW carries, which is not always the argument that
 * fetched it — asking for IND_STOCK returns rows stamped `STOCK`.
 *
 * Deliberately partial. An unmapped type throws rather than defaulting: silently
 * classifying an unknown holding as EQUITY would feed a wrong asset class straight
 * into allocation drift and the IPS bands.
 */
const KIND_BY_ASSET_TYPE: Record<string, InstrumentSeed['kind']> = {
  STOCK: 'EQUITY', IND_STOCK: 'EQUITY', ETF: 'ETF', MF: 'MF',
  BOND: 'BOND', EPF: 'EPF', SA: 'CASH', US_STOCK: 'EQUITY',
};

const CURRENCY_BY_ASSET_TYPE: Record<string, 'INR' | 'USD'> = { US_STOCK: 'USD' };

/**
 * The payload stamps EVERY Indian ETF with asset_type 'STOCK', so the 'ETF' entry above
 * is unreachable from a real capture and there is no 'GOLD' asset_type at all. Left
 * alone, gold and liquid ETFs land as EQUITY — which erases the one allocation
 * recommendation this portfolio actually has (GOLD 1.32% against a 5% floor) and
 * overstates equity against its IPS band.
 *
 * Name-based, because the payload gives us nothing else to go on. Narrow on purpose:
 * only a row the provider already called a share is reconsidered.
 */
const GOLD_HINT = /\bgold\b/i;
const ETF_HINT = /\bETFs?\b|BeES\b/i;

function kindFor(assetType: string, name: string): InstrumentSeed['kind'] | undefined {
  const base = KIND_BY_ASSET_TYPE[assetType];
  if (base !== 'EQUITY') return base;
  if (GOLD_HINT.test(name)) return 'GOLD';
  if (ETF_HINT.test(name)) return 'ETF';
  return base;
}

const ISIN = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/;

/** Money values arrive as INR for every asset class, US holdings included. */
function instrumentIdFor(h: RemoteHolding): string {
  const code = h.investment_code?.trim();
  if (code && ISIN.test(code)) return `ISIN:${code}`;
  if (code) return `IND:${code}`;
  return `IND:${(h.investment ?? 'UNNAMED').replace(/\s+/g, '-').toUpperCase()}`;
}

/** Map INDmoney's internal codes to our canonical IDs (C-A reconciliation).
 *  From the owner's reconciliation table in MEMORY.md. */
const INDMONEY_TO_CANONICAL: Record<string, string> = {
  // MFs
  '5536': 'MF:5536',      // ICICI Nifty 50 Index
  '3229': 'MF:3229',      // Parag Parikh Flexi Cap
  '2995': 'MF:2995',      // ICICI Large Cap
  '3097': 'MF:3097',      // HDFC Mid Cap
  '3113': 'MF:3113',      // Motilal Midcap
  '1005544': 'MF:1005544', // Bandhan Small Cap
  // Stocks/ETFs
  'INDS19182': 'NSE:INDS19182',  // NIFTYBEES
  'INDS29570': 'NSE:INDS29570',  // GOLDBEES
  'INDS28892': 'NSE:INDS28892',  // LIQUIDBEES
  'INDS01338': 'NSE:INDS01338',  // RPOWER
  // Bonds (by ISIN)
  'INE148I07GL3': 'ISIN:INE148I07GL3',  // Sammaan 2026
  'INE148I07TX1': 'ISIN:INE148I07TX1',  // Sammaan 2029
  'INE532F07EK1': 'ISIN:INE532F07EK1',  // Edelweiss 2033
  // EPF / Savings - owner-specific
  'SERVICE_NOW_EPF': 'EPF:SERVICE_NOW',
  'SAVINGS_HDFC_FEDERAL': 'CASH:SAVINGS_HDFC_FEDERAL',
  // US stocks
  '118186': 'US:AAPL',  // Apple Inc. — owner screenshot (2026-08-25) proved this code
                        // is Apple itself, NOT a basket aggregate: the six US codes are
                        // the whole US book and no basket product exists.
};

const ALNUM = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Resolves a live instrument id to the owner-curated canonical identity, or undefined.
 * Live ids carry an 'IND:' prefix ('IND:5536') while the map is keyed by bare code —
 * matching on BOTH is what lets the seed ever be superseded. ISIN-shaped ids are
 * canonical as-is. Statement codes (EPF company name, bank account numbers) match on
 * alphanumeric-normalized prefixes so separator drift cannot break them. Anything else
 * is undefined — an unknown stays unknown rather than being invented (FR-02 discipline).
 */
export function resolveCanonicalId(id: string): string | undefined {
  if (!id) return undefined;
  const direct = INDMONEY_TO_CANONICAL[id];
  if (direct) return direct;
  const bare = id.startsWith('IND:') ? id.slice(4) : id;
  const viaBare = INDMONEY_TO_CANONICAL[bare];
  if (viaBare) return viaBare;
  const bareIsin = bare.replace(/^ISIN:/, '');
  if (ISIN.test(bareIsin)) return `ISIN:${bareIsin}`;
  // instrumentIdFor() uppercases and dash-joins spaces, so statement-code matching
  // runs on the alphanumeric skeleton of the PREFIX-STRIPPED id.
  const norm = ALNUM(bare);
  if (norm === 'servicenowsoftwaredevelopmentindiapvt') return 'EPF:SERVICE_NOW';
  if (norm.startsWith('3004965federal')) return 'CASH:SAVINGS_HDFC_FEDERAL';
  if (norm.startsWith('3004965hdfcbank')) return 'CASH:SAVINGS_HDFC_FEDERAL';
  return undefined;
}

/**
 * Live rows speak the seed's account language: broker provenance normalized to the
 * Account union ('Zerodha ' -> 'zerodha'), with per-type fallbacks where INDmoney's
 * own broker field is blank (EPF rows, bank rows, bonds). Unknown brokers fold into
 * 'indmoney' rather than inventing a new Account value.
 */
function brokerAccountFor(h: RemoteHolding): Account {
  const broker = (h.broker ?? '').trim().toLowerCase();
  if (broker === 'zerodha') return 'zerodha';
  if (broker === 'groww') return 'groww';
  if (broker === 'indmoney' || broker === '') {
    const t = h.asset_type ?? '';
    if (t === 'EPF') return 'epf';
    if (t === 'SA') return 'bank';
    return 'indmoney';
  }
  return 'indmoney';
}

export class RemoteIndmoneySource implements Source {
  readonly name = 'indmoney';

  /** The authenticated client, so the daily balance capture can reuse this OAuth path
   *  instead of standing up a second one. Read-only tools only — see `allowedTools`. */
  get client(): McpClient { return this.opts.client; }

  constructor(
    private readonly opts: {
      client: McpClient;
      assetTypes?: readonly string[];
      /**
       * networth_holdings costs 2 against a 15-per-minute budget, so six classes
       * sit just inside one window. Spacing the calls keeps a sync from tipping
       * into the rate limiter; tests pass 0.
       */
      spacingMs?: number;
      /** Injectable for tests; defaults to a real timer. */
      sleep?: (ms: number) => Promise<void>;
    },
  ) {}

  /**
   * Deferred minor #9, fixed on touch 2026-10-15: a throttled reply carrying a numeric
   * `retry_after_seconds` (capped at 120) is waited out (plus 1 s) and retried ONCE. A second
   * consecutive throttle is returned as-is, so the caller's parser stays fatal on it.
   */
  private async callWithRetry(tool: string, args: Record<string, unknown>): Promise<{ result?: string }> {
    const envelope = await this.opts.client.callTool<{ result?: string }>(tool, args);
    let retryAfter: unknown;
    try {
      const body = JSON.parse(envelope?.result ?? 'null') as { error?: unknown; retry_after_seconds?: unknown } | null;
      if (body?.error === 'rate_limit_exceeded') retryAfter = body.retry_after_seconds;
    } catch { /* not JSON: the caller's parser reports it */ }
    if (typeof retryAfter !== 'number' || !Number.isFinite(retryAfter) || retryAfter < 0) return envelope;
    const sleep = this.opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    // Capped: a huge retry_after would stall the sync silently; still one retry after the cap.
    await sleep((Math.min(retryAfter, 120) + 1) * 1000);
    return this.opts.client.callTool<{ result?: string }>(tool, args);
  }

  async fetch(): Promise<{ rows: SourceRow[]; asOf: string }> {
    const types = this.opts.assetTypes ?? ASSET_TYPES;
    const spacing = this.opts.spacingMs ?? 9_000;
    const holdings: RemoteHolding[] = [];

    for (const [i, assetType] of types.entries()) {
      if (i > 0 && spacing > 0) await new Promise((r) => setTimeout(r, spacing));
      holdings.push(...await this.fetchOne(assetType));
    }

    return { rows: aggregate(holdings), asOf: new Date().toISOString() };
  }

  async fetchSips(): Promise<{ rows: SipRow[]; asOf: string }> {
    const envelope = await this.callWithRetry('mf_sips', {});
    return { rows: parseMfSips(envelope), asOf: new Date().toISOString() };
  }

  private async fetchOne(assetType: string): Promise<RemoteHolding[]> {
    const envelope = await this.callWithRetry('networth_holdings', { asset_type: assetType });

    // callTool hands back the tool's own envelope: one `result` key holding a JSON string.
    if (typeof envelope?.result !== 'string') {
      throw new Error(
        `could not parse INDmoney networth_holdings payload for ${assetType} — the tool ` +
        'contract changed; recapture the fixture before trusting this sync',
      );
    }

    const payload = JSON.parse(envelope.result) as {
      holdings?: RemoteHolding[]; error?: string; message?: string; holding_error?: boolean;
    };

    // A throttled call answers successfully with an error body instead of holdings.
    // Reading that as "no holdings" would wipe the portfolio, so it is fatal.
    if (payload.error) {
      throw new Error(`INDmoney refused networth_holdings for ${assetType}: ${payload.error} — ${payload.message ?? '(no message)'}`);
    }
    if (payload.holding_error) {
      throw new Error(`INDmoney reported holding_error for ${assetType}; the book may be partial — refusing to sync it`);
    }
    if (!Array.isArray(payload.holdings)) {
      throw new Error(
        `could not parse INDmoney networth_holdings payload for ${assetType} — the tool ` +
        'contract changed; recapture the fixture before trusting this sync',
      );
    }
    return payload.holdings;
  }
}

/**
 * One instrument per broker-folio. The same fund arrives once per broker — ICICI
 * Nifty 50 comes back from two INDmoney folios AND a Zerodha folio — and leaving
 * them as separate rows would collide on (snapshot, instrument). Grouping is by
 * (instrument, broker-normalized account): the two INDmoney folios merge with each
 * other while the Zerodha folio stays distinct, because the account label is what
 * the C-A reconciliation keys on and what the owner reads.
 */
function aggregate(holdings: RemoteHolding[]): SourceRow[] {
  const byKey = new Map<string, SourceRow>();

  for (const h of holdings) {
    const assetType = h.asset_type ?? '';
    const kind = kindFor(assetType, h.investment ?? '');
    if (!kind) {
      throw new Error(
        `unmapped INDmoney asset_type '${assetType}' on '${h.investment ?? '(unnamed)'}' — ` +
        'add it to KIND_BY_ASSET_TYPE deliberately rather than guessing an asset class',
      );
    }
    if (typeof h.market_value !== 'number') {
      throw new Error(`INDmoney holding '${h.investment ?? '(unnamed)'}' has no numeric market_value`);
    }

    const id = instrumentIdFor(h);
    const account = brokerAccountFor(h);
    // A non-numeric invested_amount ('unknown') is FR-02 unknown cost, never zero.
    //
    // For BONDS `invested_amount` is FACE VALUE, not cost — confirmed exactly against
    // the owner's portal (MEMORY.md § Owner true-up item 1). The API returns 300000 /
    // 100000 / 220000, which is precisely units x face; the real cost is 2,84,057.70 /
    // 95,941.91 / 2,20,000.00. The two Sammaan bonds were bought below par, which is
    // why their YTM exceeds their coupon. This source simply does not know bond cost,
    // and FR-02 says an unknown is NULL — never the number that happens to be to hand.
    // (`total_pnl` / `pnl_per` are computed against face too, so they are unusable here
    // for the same reason.)
    const cost = kind === 'BOND' ? null
      : typeof h.invested_amount === 'number' && h.invested_amount > 0
      ? rupees(h.invested_amount.toFixed(2))
      : null;
    const key = `${id}|${account}`;
    const existing = byKey.get(key);

    if (!existing) {
      byKey.set(key, {
        instrumentId: id,
        account,
        quantity: h.total_units ?? 0,
        valuePaise: rupees(h.market_value.toFixed(2)),
        avgCostPaise: cost,
        instrument: {
          id, kind, name: h.investment ?? id,
          currency: CURRENCY_BY_ASSET_TYPE[assetType] ?? 'INR',
          canonicalId: resolveCanonicalId(id),
        },
      });
      continue;
    }

    existing.quantity += h.total_units ?? 0;
    existing.valuePaise = (existing.valuePaise + rupees(h.market_value.toFixed(2))) as Paise;
    // Any leg of unknown cost makes the aggregate cost unknown — not a partial sum.
    existing.avgCostPaise = existing.avgCostPaise === null || cost === null
      ? null
      : (existing.avgCostPaise + cost) as Paise;
  }

  return [...byKey.values()];
}

export interface SipRow {
  sipId: string; instrumentId: string; isin: string | null; fundName: string;
  fundType: string | null; category: string | null; frequency: string;
  amountPaise: bigint; stepUpRaw: number | null; stepUpFreq: string | null;
  /** YYYY-MM-DD. INDmoney sends DD-MM-YYYY. */
  startDate: string;
}

/**
 * The owner's ACTIVE mutual fund SIPs (spec 2026-10-14 §1.2). Stopped and paused SIPs
 * are absent by design. An error body or a missing list throws: reading either as "no
 * SIPs" would hand the sizer the whole budget. `mf_sips: []` is a real answer.
 */
export function parseMfSips(envelope: unknown): SipRow[] {
  const raw = (envelope as { result?: unknown } | null)?.result;
  const contractChanged = 'could not parse INDmoney mf_sips payload — the tool contract changed; recapture the fixture before trusting this sync';
  if (typeof raw !== 'string') throw new Error(contractChanged);
  let payload: { mf_sips?: unknown; error?: string; message?: string; holding_error?: boolean } | null;
  try { payload = JSON.parse(raw) as typeof payload; } catch { throw new Error(contractChanged); }
  if (payload === null || typeof payload !== 'object') throw new Error(contractChanged);
  if (payload.error) throw new Error(`INDmoney refused mf_sips: ${payload.error} — ${payload.message ?? '(no message)'}`);
  // As with holdings: a partial answer read as "no SIPs" would free the whole budget.
  if (payload.holding_error) throw new Error('INDmoney reported holding_error for mf_sips; the SIP list may be partial — refusing to sync it');
  if (!Array.isArray(payload.mf_sips)) throw new Error('INDmoney mf_sips payload has no mf_sips list — the tool contract changed');

  const str = (v: unknown) => (v === null || v === undefined || v === '' ? null : String(v));
  const rows: SipRow[] = [];
  for (const fund of payload.mf_sips as Record<string, unknown>[]) {
    // A fund entry without the list would otherwise read as "this fund has no SIPs".
    if (!Array.isArray(fund['active_sips'])) throw new Error(`mf_sips: fund ${String(fund['name'])} has no active_sips list`);
    for (const s of fund['active_sips'] as Record<string, unknown>[]) {
      const id = String(s['sip_id']);
      // Identity and frequency are required, never defaulted: a guessed fund or cadence
      // would silently misstate the monthly commitment.
      for (const key of ['sip_id', 'fund_id', 'sip_frequency'] as const) {
        if (str(s[key]) === null) throw new Error(`mf_sips: SIP ${id} has no ${key}`);
      }
      const amount = s['amount'];
      if (typeof amount !== 'number' || !Number.isInteger(amount) || amount <= 0) {
        throw new Error(`mf_sips: SIP ${id} has amount ${String(amount)}, not a positive whole rupee figure`);
      }
      const date = /^(\d{2})-(\d{2})-(\d{4})$/.exec(String(s['sip_start_date'] ?? ''));
      if (!date) throw new Error(`mf_sips: SIP ${id} has start date ${String(s['sip_start_date'])}, not DD-MM-YYYY`);
      const stepUp = s['is_step_up_sip'] === true;
      rows.push({
        sipId: id,
        instrumentId: `IND:${String(s['fund_id'])}`,
        isin: str(fund['isin']),
        fundName: String(fund['name']),
        fundType: str(fund['fundType']),
        category: str(fund['category']),
        frequency: String(s['sip_frequency']),
        amountPaise: rupees(amount),
        stepUpRaw: stepUp && typeof s['step_up_by'] === 'number' ? s['step_up_by'] : null,
        stepUpFreq: stepUp ? str(s['step_up_freq']) : null,
        startDate: `${date[3]}-${date[2]}-${date[1]}`,
      });
    }
  }
  return rows;
}

/**
 * Fund metadata for a set of INDmoney fund ids.
 *
 * Shape captured from a real `get_mf_funds_details` response on 2026-09-21:
 * `{ success, data: [ { fund_id, data: { fund_detail: { aum, expense_ratio, category,
 * benchmark_name, ... } } } ] }`. `aum` is in rupees crore and `expense_ratio` is a
 * percent — both verified against known fund sizes rather than inferred from the names.
 *
 * A fund the tool has nothing for is skipped, not defaulted: a missing expense ratio is
 * NULL, and scoring it as 0 would read as a free fund and rank it top.
 */
interface RemoteMfDetail {
  fundId: string;
  expenseRatioPct: number | null;
  aumCrore: number | null;
  category: string | null;
  benchmarkName: string | null;
}

export async function fetchMfDetails(
  client: McpClient,
  fundIds: readonly string[],
): Promise<RemoteMfDetail[]> {
  if (fundIds.length === 0) return [];
  const envelope = await client.callTool<{ result?: string }>(
    'get_mf_funds_details', { fund_ids: fundIds.join(',') },
  );
  if (typeof envelope?.result !== 'string') {
    throw new Error(
      'could not parse INDmoney get_mf_funds_details payload — the tool contract '
      + 'changed; recapture the fixture before trusting this sync',
    );
  }

  const payload = JSON.parse(envelope.result) as {
    success?: boolean;
    error?: string;
    message?: string;
    data?: { fund_id: number | string; data?: { fund_detail?: Record<string, unknown> } }[];
  };
  if (payload.error) {
    throw new Error(
      `INDmoney refused get_mf_funds_details: ${payload.error} — ${payload.message ?? '(no message)'}`,
    );
  }
  if (!Array.isArray(payload.data)) {
    throw new Error(
      'could not parse INDmoney get_mf_funds_details payload — the tool contract '
      + 'changed; recapture the fixture before trusting this sync',
    );
  }

  const num = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) ? v : null;
  const str = (v: unknown): string | null =>
    typeof v === 'string' && v.trim() !== '' ? v.trim() : null;

  const out: RemoteMfDetail[] = [];
  for (const row of payload.data) {
    const d = row.data?.fund_detail;
    if (d === undefined) continue;
    out.push({
      fundId: String(row.fund_id),
      expenseRatioPct: num(d['expense_ratio']),
      aumCrore: num(d['aum']),
      category: str(d['category']),
      benchmarkName: str(d['benchmark_name']),
    });
  }
  return out;
}
