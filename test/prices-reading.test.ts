// Reading prices from pages, without a database. Wrong numbers are the danger here, so most tests are about what must not be read.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { canAnswer, pageText, verify } from '../src/prices/ask.ts';
import { findPrice, hasCards } from '../src/prices/cards.ts';
import { names, type Wanted } from '../src/prices/find.ts';
import { datesIn, dayAt, numberIn, plainNumber, readPage } from '../src/prices/page.ts';
import { card, cardPage, goods, oneTable, row, shares, table, threeTables } from './fake-price-pages.ts';

const NOW = '2026-12-25';
const money = (code: string, name = `The ${code}`): Wanted => ({ id: code, kind: 'currency', name, code, unit: 'birr' });
const share = (code: string, name: string): Wanted => ({ id: code, kind: 'share', name, code, unit: 'birr' });
const good = (code: string, name: string, unit: string): Wanted => ({ id: code, kind: 'commodity', name, code, unit });
const find = (html: string, item: Wanted) => findPrice(readPage(html), item, NOW);
const price = (value: number, selling: number | null = null, day = NOW) => ({ price: { value, selling, day } });
const wrong = (result: ReturnType<typeof find>, words: RegExp) => assert.match(result && 'wrong' in result ? result.wrong : JSON.stringify(result), words);
const unclear = { unclear: true };

test('one table: cash prices first, and the transaction price only for what has no cash price', () => {
  const html = oneTable(NOW, [['USD', '162.1000', '165.3000'], ['EUR', '188.30', '192.07']], [['USD', '161.9000', '165.1000'], ['KES', '1.2464', '1.2713']]);
  assert.deepEqual(find(html, money('USD')), price(162.1, 165.3));
  assert.deepEqual(find(html, money('EUR')), price(188.3, 192.07));
  assert.deepEqual(find(html, money('KES')), price(1.2464, 1.2713));
  assert.equal(find(html, money('GBP')), null);
});

test('three tables: cash wins although it comes second, and an average never counts', () => {
  const html = threeTables(NOW, [['USD', '161.1', '164.4'], ['KES', '1.21', '1.23']], [['USD', '161.5', '164.9']], [['USD', '163.6', '167.2'], ['AED', '46.1', '47.1']]);
  assert.deepEqual(find(html, money('USD')), price(161.5, 164.9));
  assert.deepEqual(find(html, money('KES')), price(1.21, 1.23));
  assert.equal(find(html, money('AED')), null);
});

test('buying and selling have to make sense together', () => {
  const rates = (buying: string, selling: string) => oneTable(NOW, [['USD', buying, selling]]);
  wrong(find(rates('165.3', '162.1'), money('USD')), /higher than selling/);
  wrong(find(rates('162.1', '1,653.00'), money('USD')), /too far apart/);
  wrong(find(rates('162.1', '-'), money('USD')), /selling price is missing/);
  wrong(find(rates('$162.1', '$165.3'), money('USD')), /not in birr/);
  assert.equal(find(rates('-', '-'), money('USD')), null);
  assert.deepEqual(find(rates('162.1 ETB', 'Br. 165.3'), money('USD')), price(162.1, 165.3));
  // Headers in the other order, and without any.
  assert.deepEqual(find(table(row('Currency', 'Selling', 'Buying'), row('USD', '165.3', '162.1')), money('USD')), price(162.1, 165.3));
  assert.deepEqual(find(table(row('USD', '162.1', '165.3')), money('USD')), price(162.1, 165.3));
  assert.deepEqual(find(table(row('USD', '162.1', '165.3', '2')), money('USD')), unclear, 'three numbers and no headers');
  assert.deepEqual(find(table(row('Currency', 'Mid rate'), row('USD', '162.1')), money('USD')), unclear);
  // Cash and transaction next to each other, with headers over two rows.
  const wide = '<table><tr><th rowspan="2">Currency</th><th colspan="2">Transaction</th><th colspan="2">Cash</th></tr><tr><th>Buying</th><th>Selling</th><th>Buying</th><th>Selling</th></tr>'
    + `${row('USD', '161', '164', '162', '165')}</table>`;
  assert.deepEqual(find(wide, money('USD')), price(162, 165));
  wrong(find(oneTable(NOW, [['USD', '162', '165'], ['USD', '163', '166']]), money('USD')), /twice/);
});

test('numbers', () => {
  const values: [string, number | null][] = [
    ['1,877.86', 1877.86], ['1 877.86', 1877.86], ['1.877,86', 1877.86], ['162,1768', 162.1768], ['12,345,678', 12345678], ['0.5', 0.5], ['1,87', 1.87],
    ['1,8777.86', null], ['1.2.3', null], ['12,34,567', null], ['', null], ['.', null]];
  for (const [text, value] of values) assert.equal(plainNumber(text), value, text);
  for (const text of ['+1.2', '-3', '−3', '1.2%', '▲ 4', '(4)', '2.5*', '162 .17', 'about 5', '5 people', '12-14', '16:30', 'N/A', 'A$ 5', '']) assert.equal(numberIn(text), null, text);
  assert.deepEqual(['162.17', 'ETB 162.17', '1,650.40 birr', 'US$2,650', '71.2 USD/bbl'].map((t) => numberIn(t)?.value), [162.17, 162.17, 1650.4, 2650, 71.2]);
  // A footnote does not grow onto the number.
  assert.equal(find(oneTable(NOW, [['USD', '162.1<sup>1</sup>', '165.3']]), money('USD')), null);
});

test('names and codes', () => {
  const usd = money('USD', 'US dollar');
  for (const cell of ['USD', 'usd', 'US Dollar', 'USD - US Dollar', 'US Dollar (USD)', 'USD/ETB', '1 USD']) assert.deepEqual(names(cell, usd), { per: 1 }, cell);
  for (const cell of ['USDT', 'XUSD', 'EUR/USD', 'USD/EUR', 'ETB/USD', 'Dollar', 'USD 2026', '']) assert.equal(names(cell, usd), null, cell);
  assert.deepEqual([names('100 JPY', money('JPY')), names('JPY (100)', money('JPY'))], [{ per: 100 }, { per: 100 }]);
  const tele = share('TELE', 'Ethio Telecom');
  for (const cell of ['TELE', 'Ethio Telecom', 'ETHIO TELECOM S.C.', 'TELE Ethio Telecom', 'TELE - Ethio telecom, Addis Ababa', 'Ethio Telecom (TELE)']) assert.ok(names(cell, tele), cell);
  for (const cell of ['TELEBIRR', 'TELE BANK', 'Telecom', 'Ethio Telecom bond']) assert.equal(names(cell, tele), null, cell);
  const gold = good('GOLD', 'Gold', 'USD per ounce');
  assert.ok(names('Gold (USD/oz)', gold));
  for (const cell of ['BARRICK GOLD CORP', 'Gold 18K', 'White gold']) assert.equal(names(cell, gold), null, cell);
  assert.ok(names('Arabica coffee', good('', 'Coffee Arabica', '')));
});

test('for how many units a price is', () => {
  const html = (...rows: string[]) => table(row('Currency', 'Unit', 'Buying', 'Selling'), ...rows);
  assert.deepEqual(find(html(row('JPY', '100', '106.25', '108.38')), money('JPY')), price(1.0625, 1.0838));
  assert.deepEqual(find(html(row('100 JPY', '', '106.25', '108.38')), money('JPY')), price(1.0625, 1.0838));
  wrong(find(html(row('JPY', '37', '106.25', '108.38')), money('JPY')), /units/);
});

test('shares and commodities: the price, not the change, the day before, or the volume', () => {
  const html = shares(NOW, [['AWAB', 'Awash Bank', '2,213.17', '1.10'], ['TELE', 'Ethio Telecom', '408.21', '-0.58'], ['ZERO', 'Zero', '0.00', '0']]);
  assert.deepEqual(find(html, share('AWAB', 'Awash Bank')), price(2213.17));
  assert.deepEqual(find(html, share('', 'Ethio Telecom')), price(408.21));
  assert.equal(find(html, share('AWA', 'Awash')), null);
  wrong(find(html, share('ZERO', 'Zero')), /zero/);
  const one = (heads: string[], cells: string[]) => find(table(row('Company', ...heads), row('TELE', ...cells)), share('TELE', 'Ethio Telecom'));
  assert.deepEqual(one(['Last traded price', 'Shares traded'], ['408', '500']), price(408));
  assert.deepEqual(one(['Price per share', 'Number of shares'], ['408', '500']), price(408));
  assert.deepEqual(one(['Price (USD)', 'Price (ETB)'], ['2.5', '408']), price(408));
  wrong(one(['Price (USD)', 'Volume'], ['2.5', '500']), /usd and not in birr/);
  assert.deepEqual(one(['Price', 'Rate'], ['2.5', '408']), unclear);
  assert.deepEqual(one(['Volume', 'Change %'], ['500', '4']), unclear);
  assert.equal(one(['Previous close'], ['408']), null);
  assert.deepEqual(find(table(row('TELE', '408.21')), share('TELE', 'x')), price(408.21));
  assert.deepEqual(find(table(row('TELE', '408.21', '500')), share('TELE', 'x')), unclear);

  const list = goods(NOW, [['Gold', '2,650.40', 'USD/oz'], ['Coffee, Arabica', '342.10', 'USc/lb'], ['Wheat', '212', 'EUR/t'], ['Sesame', '1,490', 'USD per kg']]);
  assert.deepEqual(find(list, good('GOLD', 'Gold', 'USD per ounce')), price(2650.4));
  wrong(find(list, good('ARABICA', 'Coffee Arabica', 'USD per pound')), /cent per pound and not in USD per pound/);
  wrong(find(goods(NOW, [['Coffee', '293.41', 'USd/Lbs']]), good('', 'Coffee', 'USD per pound')), /cent per pound and not in USD per pound/);
  wrong(find(list, good('WHEAT', 'Wheat', 'USD per tonne')), /eur per tonne/);
  wrong(find(list, good('SESAME', 'Sesame', 'USD per tonne')), /per kilogram/);
});

test('days', () => {
  const day = (text: string) => datesIn(text, NOW).map((d) => d.day);
  for (const text of ['December 24, 2026', 'Dec. 24 2026', '24 December 2026', '24th Dec, 2026', '24-Dec-2026', '2026-12-24', '24/12/2026', '12/24/2026', '24.12.2026']) assert.deepEqual(day(text), ['2026-12-24'], text);
  assert.deepEqual(day('12/11/2026'), [null], 'November or December');
  assert.deepEqual(datesIn('03/04/2026', '2026-04-05')[0]!.day, '2026-04-03', 'only one of them was in the last days');
  assert.deepEqual(day('31 November 2026, © 2026, Report 2022 - 2023, version 1.2.2026.4'), []);

  const usd = money('USD');
  const rates = (over: string) => oneTable(over, [['USD', '162.1', '165.3']]);
  assert.deepEqual(find(rates('2026-12-23'), usd), price(162.1, 165.3, '2026-12-23'));
  wrong(find(rates('2026-12-01'), usd), /old \(2026-12-01\)/);
  wrong(find(rates('2026-12-27'), usd), /not come yet/);
  const plain = table(row('Currency', 'Buying', 'Selling'), row('USD', '162.1', '165.3'));
  assert.deepEqual(find(plain, usd), price(162.1, 165.3), 'without a day it is today');
  assert.deepEqual(find(`${plain}<p>Last updated: 23 December 2026</p>`, usd), price(162.1, 165.3, '2026-12-23'));
  assert.deepEqual(find(`${plain}<p>Our party was on 1 May 2020.</p>`, usd), price(162.1, 165.3));
  assert.deepEqual(find(`<p>1 May 2020</p><p>${'Words. '.repeat(200)}</p>${plain}`, usd), price(162.1, 165.3), 'far away');
  wrong(find(`<p>Applicable on 1 May 2020</p><p>${'Words. '.repeat(200)}</p>${plain}`, usd), /old/);
  wrong(find(`<p>Date: 12/11/2026</p>${plain}`, usd), /two ways/);
  // A day in each row, which is not the day a company was listed.
  const dated = table(row('Symbol', 'Listed on date', 'Last price', 'Updated'), row('TELE', '1 May 2020', '408', '24 Dec 2026'));
  assert.deepEqual(find(dated, share('TELE', 'x')), price(408, null, '2026-12-24'));
  assert.deepEqual(dayAt([{ text: 'x', table: false }], 0, NOW), { day: NOW });
});

test('odd pages are read without failing, and quickly', () => {
  for (const html of ['', '<table>', '<table><tr><td>USD', '<td>USD</td><td>1</td>', '</table></tr>', '<table><tr></tr></table>']) assert.equal(find(html, money('USD')), null, html);
  // Forgotten end tags, and a table for the layout around the real one.
  assert.deepEqual(find('<table><tr><td>USD<td>162.1<td>165.3<tr><td>EUR<td>188<td>192</table>', money('USD')), price(162.1, 165.3));
  assert.deepEqual(find(`<table><tr><td>Menu</td><td>${oneTable(NOW, [['USD', '162.1', '165.3']])}</td></tr></table>`, money('USD')), price(162.1, 165.3));
  const start = Date.now();
  for (const html of ['<table>'.repeat(50_000), '<tr><td colspan=999 rowspan=999>1'.repeat(30_000), `<table>${row('USD', '1').repeat(20_000)}`, `<p>${'1 May '.repeat(100_000)}`, '<table><tr>' + '<td>1,'.repeat(100_000),
    `<table>${row(`${'USD '.repeat(100)}`, '9'.repeat(400)).repeat(5000)}`]) find(html, money('USD'));
  assert.ok(Date.now() - start < 8000, `${Date.now() - start} ms`);
});

test('what the AI says counts only when the page says it', () => {
  const html = `<h1>Prices</h1><p>As of 24 December 2026</p><div>Gold</div><div>2,650.40 USD/oz</div><div>+12.5 (0.47%)</div><div>Silver</div><div>31.20 USD/oz</div>
    <div>Brent crude</div><div>-1.10</div><div>71.35</div><p>Buying US Dollar USD</p><p>162.10</p><p>165.30</p><p>EUR 188.10 192.40</p>`;
  const page = readPage(html);
  const [gold, silver, brent] = [good('GOLD', 'Gold', 'USD per ounce'), good('SILVER', 'Silver', 'USD per ounce'), good('', 'Brent crude', 'USD per barrel')];
  const usd = money('USD', 'US dollar');
  const all = [gold, silver, brent, usd, money('EUR', 'Euro')];
  const say = (item: Wanted, value: number, quote: string, over = {}) => verify(page, item, all, { item: 0, value, selling: null, unit: '', quote, ...over }, NOW);
  assert.deepEqual(say(gold, 2650.4, 'Gold 2,650.40 USD/oz'), { value: 2650.4, selling: null, day: '2026-12-24' });
  assert.deepEqual(say(brent, 71.35, 'Brent crude | -1.10 | 71.35'), { value: 71.35, selling: null, day: '2026-12-24' });
  assert.deepEqual(say(usd, 162.1, 'USD 162.10 165.30', { selling: 165.3, unit: 'birr' }), { value: 162.1, selling: 165.3, day: '2026-12-24' });
  for (const [why, result] of Object.entries({
    'not on the page': say(gold, 2700, 'Gold 2,700 USD/oz'), 'another number than the quote': say(gold, 2650, 'Gold 2,650.40 USD/oz'),
    'a cut number': say(gold, 2, 'Gold 2'), 'a longer cut': say(gold, 2650, 'Gold 2,650'), 'a change': say(gold, 12.5, 'Gold 2,650.40 USD/oz +12.5'),
    'a percent': say(gold, 0.47, 'Gold 2,650.40 USD/oz +12.5 (0.47%'), 'a falling price': say(brent, 1.1, 'Brent crude -1.10'),
    "another item's": say(gold, 31.2, 'Gold 2,650.40 USD/oz +12.5 (0.47%) Silver 31.20'), 'without the name': say(gold, 31.2, '31.20 USD/oz'),
    'the year': say(gold, 2026, 'As of 24 December 2026 Gold'), 'another unit': say(gold, 2650.4, 'Gold 2,650.40 USD/oz', { unit: 'USD per gram' }),
    'only one of the two': say(usd, 162.1, 'USD 162.10 165.30'), 'the wrong way round': say(usd, 165.3, 'USD 162.10 165.30', { selling: 162.1 }),
    'the euro': say(usd, 188.1, 'USD 162.10 165.30 EUR 188.10 192.40', { selling: 192.4 }), nothing: say(gold, 2650.4, ''), 'zero': say(gold, 0, 'Gold 2,650.40'),
  })) assert.equal(result, null, why);
  assert.equal(pageText(page, [share('TELE', 'Ethio Telecom')]), null);
  assert.match(pageText(page, [gold])!, /Gold\n2,650\.40 USD\/oz/);
  const long = readPage(`<p>${'Other words. '.repeat(400)}</p>`.repeat(20) + html);
  assert.match(pageText(long, [gold])!, /Gold\n2,650\.40/);
  assert.ok(pageText(long, [gold])!.length < 20_001);
});

test('cards: a pair with its kind of price, buying / selling, and its own day', () => {
  const DAY = 'Dec 25, 2026';
  const usd = money('USD');
  const cash = card('USD/ETB', 'Cash', '162.1000 / 165.3000', DAY);
  const bank = card('USD/ETB', 'Bank Transfer', '163.1 / 166.3', 'Dec 24, 2026');
  assert.deepEqual(find(cardPage(cash, bank), usd), price(162.1, 165.3));
  assert.deepEqual(find(cardPage(bank, cash), usd), price(162.1, 165.3), 'cash first, wherever it is');
  assert.deepEqual(find(cardPage(bank, card('EUR/ETB', 'Cash', '188 / 192', DAY)), usd), price(163.1, 166.3, '2026-12-24'));
  assert.deepEqual(find(cardPage(card('USD/ETB', 'Cash', '- / -', DAY), bank), usd), price(163.1, 166.3, '2026-12-24'), 'no cash price');
  assert.deepEqual(find('<p>AED/ETB Cash 43.9 / 44.8 Effective date: Dec 25, 2026 Spread: 0.8792 USD/ETB Cash 1,162.1 / 1,165.3 Effective date: 24/12/2026 Spread: 2</p>', usd),
    price(1162.1, 1165.3, '2026-12-24'), 'all in one line');
  assert.deepEqual(find(cardPage(cash, cash), usd), price(162.1, 165.3), 'the same card twice');

  const one = (prices: string, day = DAY, pair = 'USD/ETB', type = 'Cash') => find(cardPage(card(pair, type, prices, day), bank), usd);
  wrong(one('162.1 / 165.3', 'Dec 1, 2026'), /old \(2026-12-01\)/);
  wrong(one('162.1 / 165.3', 'Dec 27, 2026'), /not come yet/);
  wrong(one('162.1 / 165.3', '12/11/2026'), /two ways/);
  wrong(one('162.1 / 165.3', ''), /no effective date/);
  wrong(one('162.1 / 165.3', 'unknown'), /no effective date/);
  wrong(one('165.3 / 162.1'), /higher than selling/);
  wrong(one('162.1 / 1653'), /too far apart/);
  wrong(one('$162.1 / $165.3'), /not in birr/);
  for (const prices of ['162.1 / -', '162.1', '+1.2 / 1.3', '1.2% / 1.3%', '162.1 / 165.3 / 170', 'about 162.1 / 165.3x']) wrong(one(prices), /not clear/);
  wrong(one('162.1 / 165.3', DAY, '100 USD/ETB'), /units/);
  wrong(one('162.1 / 165.3', DAY, 'USD/ETB', 'Cash per 100'), /not clear/);
  wrong(find(cardPage(cash, card('USD/ETB', 'Cash', '162.2 / 165.4', DAY)), usd), /twice/);
  wrong(find(cardPage(cash, card('USD/ETB', 'Cash', '162.1000 / 165.3000', 'Dec 24, 2026')), usd), /twice/);

  const euro = card('EUR/ETB', 'Cash', '188 / 192', DAY);
  for (const other of [card('ETB/USD', 'Cash', '162.1 / 165.3', DAY), card('USD/EUR', 'Cash', '0.86 / 0.88', DAY), card('EUR/USD', 'Cash', '1.16 / 1.18', DAY), card('USDT/ETB', 'Cash', '162 / 165', DAY),
    card('USD/ETB', 'Parallel market', '180 / 185', DAY), card('USD/ETB', 'Cash, black market', '180 / 185', DAY), card('USD/ETB', 'Weighted average', '162 / 165', DAY), '']) {
    assert.equal(find(cardPage(euro, other, euro), usd), null, other);
  }
  assert.equal(find(cardPage(cash), { ...usd, kind: 'share' }), null);
  // A table goes first, and pages that only speak of a pair have no cards.
  assert.deepEqual(find(table(row('USD', '150', '153')) + cardPage(cash), usd), price(150, 153));
  const talk = readPage('<p>USD/ETB 162.1 / 165.3 today</p><p>Buyers say that USD/ETB is effective.</p>');
  assert.deepEqual([hasCards(talk), findPrice(talk, usd, NOW)], [false, null]);
  assert.equal(hasCards(readPage(cardPage(cash))), true);
  const start = Date.now();
  for (const html of [cash.repeat(5000), 'USD/ETB '.repeat(200_000), `USD/ETB ${'1 '.repeat(200_000)}`, `USD/ETB ${'Cash '.repeat(200_000)}`]) find(html, usd);
  assert.ok(Date.now() - start < 4000, `${Date.now() - start} ms`);
});

test('the AI is not asked when no answer could count', () => {
  const [usd, eur, gold] = [money('USD', 'US dollar'), money('EUR', 'Euro'), good('GOLD', 'Gold', '')];
  const can = (html: string, item: Wanted) => canAnswer(readPage(html), item, [usd, eur, gold], NOW);
  for (const html of [cardPage(), '<p>USD EUR 162.1 165.3</p>', '<p>USD 162.1</p>', '<p>USD &copy; 2026, 5%</p>', '<p>USD, 24 December 2026, 25 December 2026</p>', '<p>162.1 165.3 USD</p>', '']) assert.equal(can(html, usd), false, html);
  for (const html of ['<p>USD</p><p>162.1</p><p>165.3</p>', '<p>US dollar: buying 162.1 birr, selling 165.3 birr</p>', `<p>USD</p>${'<p>Menu</p>'.repeat(100)}<p>USD 162.1 165.3</p>`]) assert.equal(can(html, usd), true, html);
  assert.deepEqual([can('<p>Gold rose by 2% to 2,650</p>', gold), can('<p>Gold rose by 2%</p>', gold)], [true, false]);
});

test('a commodity under its label, with the heading of the page', () => {
  const gram = (name: string, unit = 'birr per gram') => good('', name, unit);
  const page = (labels: string[], heading = 'Gold Price in Example Town', day = 'Dec 24, 2026') => `<title>Example</title><nav><a>24 Karat (ETB per gram)</a></nav><div>Menu</div><h1>${heading}</h1>
    <p>One price a day. Price day: ${day}</p>${labels.map((l) => l.split('|').map((x) => `<div><span>${x}</span></div>`).join('')).join('')}
    ${table(row('Karat', 'Purity', 'ETB per gram'), row('24', '99.9', '18,000.50'), row('22', '91.6', '16,500'))}<p>A gram of 24 karat gold is the purest.</p>`;
  const birr = '24 Karat (ETB per gram)|18,000.50';
  const usd = '24 Karat (USD per gram)|111.20';
  const ok = price(18000.5, null, '2026-12-24');
  for (const name of ['24 Karat', 'Gold 24 Karat', '24 Karat Gold']) assert.deepEqual(find(page([usd, birr]), gram(name)), ok, name);
  assert.deepEqual(find(page([birr, usd]), gram('Gold 24 Karat', 'USD per gram')), price(111.2, null, '2026-12-24'));
  for (const label of ['24 Karat (ETB per gram) 18,000.50', '24 Karat ETB/g: 18,000.50', '24 Karat, birr per gram|18,000.50 ETB', 'Gold 24 Karat (ETB/gram):|18,000.50']) assert.deepEqual(find(page([label]), gram('Gold 24 Karat')), ok, label);
  assert.deepEqual(find(page([birr, birr]), gram('24 Karat')), ok, 'the same twice');
  assert.deepEqual(find(page(['GOLD (USD per ounce)|2,650']), good('GOLD', 'Fine gold', 'USD per ounce')), price(2650, null, '2026-12-24'), 'by its code');

  const [gold, heavy] = [gram('Gold 24 Karat'), gram('Gold 22 Karat')];
  for (const [why, html, item] of [
    ['only another unit', page([usd]), gold], ['another amount', page(['24 Karat (ETB per ounce)|18,000.50']), gold], ['no amount', page(['24 Karat (ETB)|18,000.50']), gold],
    ['no unit', page(['24 Karat|18,000.50']), gold], ['for 10 grams', page(['24 Karat (ETB per 10 gram)|18,000.50']), gold], ['two units', page(['24 Karat (ETB per gram, USD per gram)|18,000.50']), gold],
    ['another karat', page([birr]), heavy], ['just gold', page([birr]), gram('Gold')], ['the heading is about silver', page([birr], 'Silver Price'), gold],
    ['a word too many', page(['24 Karat coins (ETB per gram)|18,000.50']), gold], ['the unit of the item is not full', page([birr]), gram('Gold 24 Karat', 'birr')],
    ['yesterday', page(['24 Karat yesterday (ETB per gram)|18,000.50']), gold], ['below yesterday', page([`Yesterday|${birr}`]), gold], ['highest', page(['24 Karat high (ETB per gram)|18,000.50']), gold],
    ['a menu', page([]), gold], ['a share', page([birr]), { ...gold, kind: 'share' }],
    ...['+12.50', '-3', '1.2%', '18,000 - 18,100', 'about 5', '0', '$18,000.50', 'Read more'].map((n) => [n, page([`24 Karat (ETB per gram)|${n}`]), gold] as const),
  ] as [string, string, Wanted][]) assert.equal(find(html, item), null, why);
  assert.deepEqual(find(page([birr, '22 Karat (ETB per gram)|16,500']), heavy), price(16500, null, '2026-12-24'));
  wrong(find(page([birr, '24 Karat (ETB per gram)|18,100']), gold), /twice/);
  wrong(find(page([birr], 'Gold Price', 'Dec 1, 2026'), gold), /old \(2026-12-01\)/);
  // A table that has the item goes first.
  assert.deepEqual(find(page([birr]) + table(row('Name', 'Price'), row('Gold 24 Karat (ETB/g)', '17,000')), gold), price(17000, null, '2026-12-24'));
});
