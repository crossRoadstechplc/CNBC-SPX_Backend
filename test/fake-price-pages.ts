// Small pages with invented numbers, built like those of the banks, a stock market and a list of commodities.
const cell = (text: string, tag = 'td') => `<${tag} class="column" style="width: 12.5%; height: 23px;">${text}</${tag}>`;
export const row = (...cells: string[]) => `<tr>${cells.map((c) => cell(c)).join('')}</tr>`;
export const table = (...rows: string[]) => `<table class="t"><tbody>\n${rows.join('\n')}\n</tbody></table>`;
export const longDay = (day: string) => new Date(day).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' });

type Rate = [code: string, buying: number | string, selling: number | string];
const NAMES: Record<string, string> = { USD: 'US Dollar', EUR: 'Euro', GBP: 'Pound Sterling', AED: 'United Arab Emirates', KES: 'Kenyan Shilling' };

/** One table with a day, the cash prices, and below them the transaction prices. */
export const oneTable = (day: string, cash: Rate[], transaction: Rate[] = []) => `<!doctype html><html><head><title>Rates</title><script>var a = "USD 1.00 2.00";</script></head><body>
<nav><a href="/">Home</a></nav><p>Learn more</p>
<table id="tablepress-1" class="tablepress"><thead><tr class="row-1"><th>${longDay(day)}</th><td></td><td></td><td></td></tr></thead><tbody>
${row('Cash Rates', '', '', '')}${row('Currency type', 'Cash Buying Rate', 'Cash Selling Rate', '')}${cash.map(([c, b, s]) => row(c, String(b), String(s), '')).join('')}
${row('Transaction Rates', '', '', '')}${row('Currency type', 'Transaction Buying Rate', 'Transaction Selling Rate', '')}${transaction.map(([c, b, s]) => row(c, String(b), String(s), '')).join('')}
${row('', '', '', '')}</tbody></table><footer>Example Bank &copy; 2026</footer></body></html>`;

/** A day above three tables: transaction, cash, and yesterday's average. */
export const threeTables = (day: string, transaction: Rate[], cash: Rate[], average: Rate[] = []) => {
  const rows = (rates: Rate[]) => rates.map(([c, b, s]) => row(`<img src="${c}.jpg" alt="" width="40" /> ${c}`, NAMES[c] ?? c, `<p>${b}</p>`, String(s), '2'));
  const head = (what: string) => row('<strong>Currency Code</strong>', '<strong>Currency Name</strong>', `<strong>${what} Buying</strong>`, `<strong>${what} Selling</strong>`, '<strong>Spread<br /></strong>');
  return `<div><h2>Market Rates</h2><p>Applicable on ${longDay(day)}</p><ul><li>Transactions Buying/Selling</li><li>Cash Buying/Selling</li><li>Weighted Average Rate</li></ul>
${table(head('Transaction'), ...rows(transaction))}<div>${table(head('Cash'), ...rows(cash))}</div>
<table><tr><td rowspan="2"><b>Currency Code</b></td><td rowspan="2"><b>Currency Name</b></td><td colspan="2"><b>Weighted Average Rate on January 2, 2026</b></td></tr>
<tr><td>Buying</td><td>Selling</td></tr>${average.map(([c, b, s]) => row(c, NAMES[c] ?? c, String(b), String(s))).join('')}</table></div>`;
};

export const shares = (day: string, list: [code: string, name: string, price: string, change: string][]) => `<h1>Market</h1><p>Closing prices of ${longDay(day)}</p>
<table><thead><tr><th>Symbol</th><th>Company</th><th>Prev. close</th><th>Last price (ETB)</th><th>Change</th><th>Change %</th><th>Volume</th></tr></thead>
<tbody>${list.map(([code, name, price, change]) => row(code, name, '99.00', price, change, `${change}%`, '1,200')).join('')}</tbody></table>`;

export const goods = (day: string, list: [name: string, price: string, unit: string][]) => `<p>Updated ${longDay(day)}</p>
<table><tr><th>Commodity</th><th>Price</th><th>Unit</th><th>Change</th></tr>${list.map(([name, price, unit]) => row(name, price, unit, '+1.2%')).join('')}</table>`;

/** No table: a card for each currency and kind of price, below a menu that names currencies too. */
export const card = (pair: string, type: string, prices: string, effective: string, captured = '2026-12-25') => `<div class="card"><div><h2><a href="/x"><span>${pair}</span></a>
<div class="badge"><span>${type}</span></div><span>${prices.replace(' / ', '<!-- --> / <!-- -->')}</span></h2></div><div><p><span>Effective date:</span> <!-- -->${effective}</p>
<p><span>Captured at:</span> ${longDay(captured)}, 10:01 <span>EAT</span></p><p><span>Spread:</span> 0.8792</p></div></div>`;
export const cardPage = (...cards: string[]) => `<nav><a>Parallel Market</a><a>Best USD to ETB Rate</a><a>KES</a></nav><h1>Example Bank Exchange Rate Dec 25, 2026 (Today)</h1>
<p>&copy; 2026 Example</p><nav><div>Parallel</div><div>More</div></nav>${cards.join('')}<footer>Parallel Market, 1 May 2020</footer>`;
