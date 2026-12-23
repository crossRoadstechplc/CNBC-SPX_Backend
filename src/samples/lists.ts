// Temporary content, written for this project. Every name, number and event in this folder is invented.
export const WRITERS = [
  { key: 'one', name: 'Sample Writer One', role: 'Columnist, trade and farming', bio: 'An invented writer who shows how a columnist page looks. Writes about farms, markets and the roads between them.' },
  { key: 'two', name: 'Sample Writer Two', role: 'Columnist, money and banking', bio: 'An invented writer who shows how a columnist page looks. Writes about savings, loans and small businesses.' },
  { key: 'three', name: 'Sample Writer Three', role: 'Guest writer, technology', bio: 'An invented writer who shows how a guest page looks. Writes about digital tools and the people who use them.' },
  { key: 'four', name: 'Sample Writer Four', role: 'Guest writer, policy', bio: 'An invented writer who shows how a guest page looks. Writes about rules, budgets and how decisions are made.' },
];

export const TERMS: Record<string, [string, string]> = {
  inflation: ['Inflation', 'A general rise in prices over time. When it is high, the same money buys less than it did a year ago.'],
  exchange: ['Exchange rate', 'The price of one currency in another, such as how much birr you pay for one dollar.'],
  interest: ['Interest rate', 'The price of borrowing money, shown as a percent of the loan for one year. Savers receive interest; borrowers pay it.'],
  share: ['Share', 'A small part of a company that people can own. If the company does well, the share can become worth more.'],
  bond: ['Bond', 'A loan that can be bought and sold. The government or company that issued it pays interest and gives the money back on a fixed date.'],
  yield: ['Yield', 'What an investment earns in a year, as a percent of the price paid for it.'],
  dividend: ['Dividend', 'A part of a company\'s profit that is paid out to the people who own its shares.'],
  export: ['Export', 'Something made or grown in one country and sold to buyers in another. Exports bring in foreign currency.'],
  import: ['Import', 'Something bought from another country. Imports are usually paid for in foreign currency.'],
  deficit: ['Budget deficit', 'The gap when a government spends more in a year than it collects. It is usually filled by borrowing.'],
  taxbase: ['Tax base', 'All the income, sales or property that a tax applies to. A wider base can bring in more money without higher rates.'],
  collateral: ['Collateral', 'Something of value, such as a house or a machine, that a borrower promises to the lender in case the loan is not paid back.'],
  cashflow: ['Cash flow', 'The money that moves in and out of a business. A business can make a profit and still run short of cash.'],
  margin: ['Profit margin', 'The part of each sale that is left after costs. A margin of 10 percent means 10 birr is kept from every 100 birr of sales.'],
  valuechain: ['Value chain', 'All the steps that turn a raw material into something a customer buys. Each step adds some value and some cost.'],
  mobilemoney: ['Mobile money', 'An account on a phone that can hold, send and receive money, often without a bank account.'],
  liquidity: ['Liquidity', 'How quickly something can be turned into cash without losing value. Cash is very liquid; a building is not.'],
  risk: ['Risk', 'The chance that things turn out worse than expected, such as losing part of the money you put in.'],
  centralbank: ['Central bank', 'The public bank that issues a country\'s money and works to keep prices and banks stable.'],
  workingcapital: ['Working capital', 'The money a business needs for daily costs, such as stock and wages, while it waits for customers to pay.'],
};

/** Round starting values on purpose, so that nobody takes them for real prices. `step`: the usual daily move, in percent. */
/** The US dollar is not here: it is the real, automatic figure, and texts link to that one by this key. */
export const DOLLAR = 'dollar';
export const FIGURES = [
  { key: 'euro', name: 'Euro', group: 'currency', unit: 'ETB', decimals: 2, start: 200, step: 0.35, onBoard: true },
  { key: 'pound', name: 'British pound', group: 'currency', unit: 'ETB', decimals: 2, start: 250, step: 0.4, onBoard: false },
  { key: 'index', name: 'Sample Share Index', group: 'shares', unit: 'points', decimals: 1, start: 1000, step: 0.8, onBoard: true },
  { key: 'banks', name: 'Sample Banks Index', group: 'shares', unit: 'points', decimals: 1, start: 500, step: 0.9, onBoard: false },
  { key: 'makers', name: 'Sample Makers Index', group: 'shares', unit: 'points', decimals: 1, start: 750, step: 1, onBoard: false },
  { key: 'coffee', name: 'Coffee', group: 'commodities', unit: 'USD per pound', decimals: 2, start: 2, step: 1.4, onBoard: true },
  { key: 'gold', name: 'Gold', group: 'commodities', unit: 'USD per ounce', decimals: 1, start: 1000, step: 0.7, onBoard: true },
  { key: 'sesame', name: 'Sesame', group: 'commodities', unit: 'USD per tonne', decimals: 0, start: 1000, step: 0.9, onBoard: false },
  { key: 'bill', name: '3-month government bill', group: 'bonds', unit: '%', decimals: 2, start: 10, step: 0.5, onBoard: false },
  { key: 'bond1', name: '1-year government bond', group: 'bonds', unit: '%', decimals: 2, start: 11, step: 0.45, onBoard: true },
  { key: 'bond10', name: '10-year government bond', group: 'bonds', unit: '%', decimals: 2, start: 12, step: 0.35, onBoard: false },
];

/** Only used for topics that have no figures yet. */
export const TOPIC_FIGURES: Record<string, string[]> = {
  economics: ['dollar', 'coffee', 'bill'], policy: ['bill', 'bond1', 'dollar'], finance: ['banks', 'bill', 'bond1'],
  markets: ['index', 'gold', 'bond10'], industries: ['coffee', 'sesame', 'makers'], technology: ['index', 'makers', 'dollar'],
};

/** Only used while "Today in five" is empty in both the draft and the published homepage. */
export const FIVE: { article: string; line: string }[] = [
  { article: 'news-economics-2', line: 'Flour costs more, and the loaf gets lighter' },
  { article: 'news-finance-1', line: 'Small lenders look at sales records instead of land papers' },
  { article: 'news-technology-1', line: 'Market stalls take phone payments, one habit at a time' },
  { article: 'news-markets-1', line: 'First-time investors ask one question before buying' },
  { article: 'news-policy-1', line: 'One counter for permits saves shop owners four trips' },
];

/** Real videos of the channel: [number at the end of the id, YouTube ID, topic, title for the dry run]. Topics follow from the titles. */
const imported: [number, string, string, string][] = [
  [229, 'KhjgE8BJ2YI', 'industries', 'IFC Commits $17 Million To Ethiopia\'s First Private Fertilizer Plant'],
  [228, '_VptrJE6zXA', 'markets', 'Ethiopian Investment Banks Preparing Firms for Public Listings'],
  [227, 'M1wMyu4rDUM', 'markets', 'Assessing The current State of Ethiopia\'s Capital Market'],
  [226, 'PEGC8d95gRI', 'markets', 'Ethiopia Attracting Investment Into Emerging Capital Market'],
  [225, 'l9pQPh3QEeA', 'economics', 'Ethiopia Coffee Exports Top $1.16BN In Four Months'],
  [224, '5GKJVyi1fm0', 'finance', 'Ethiopia Capital Market Licenses for Two New Investment Banks'],
  [223, '_HumeUBj2Ls', 'economics', 'Ethiopia\'s GDP Revalued At $210 7BN'],
  [222, '8A8Qvl_Ws4Q', 'industries', 'Ethiopian Airlines Expands West African Connectivity'],
  [221, '620vOAxshwo', 'policy', 'Ethiopia Seek $543MN World Bank Funding Shift'],
  [220, '51Un0C2o1B0', 'markets', 'Ethiopia\'s Treasury Bill Yields Fall as Demand Strengthens'],
  [219, 'WKMoTRzz6U4', 'finance', 'CNBC Interview With Mickeal Addisu'],
  [218, 'xl9Xvv3XW-A', 'finance', 'CNBC Africa Interview With Mickeal Addisu'],
  [217, 'bahj4HatmyM', 'policy', 'NBE Holds Main Interest rates at 16%'],
  [216, '8skjYIAJR3Q', 'economics', 'Ethiopia Attracts 1.43 Billion Dollars of FDI'],
  [215, '8rDsljMu8P0', 'economics', 'Ethiopia\'s Export Rises 25.8%'],
  [214, 'EpV-c4BO9G8', 'finance', 'Ethiopia Inter Bank Market Tops 4 Trillion Birr'],
  [213, 'k01bfBVpvxo', 'finance', 'Ethiopia Targets 1 Trillion Birr In Agricultural Finance'],
  [212, 'ufIHyQstKBA', 'industries', 'Ethiopia Launches Its First $50 Million Gold Refinary'],
  [211, 'LF66zds1pIQ', 'economics', 'Gold and Coffee Drive East Africa\'s $13 4B Export Target'],
  [210, 'eEh71V_v3OA', 'finance', 'Africa Credit Rating Agency Launches in Mauritius'],
  [209, 'xGSOv45pbJA', 'markets', 'Ethiopia\'s Capital Market: New Opportunities for Investors'],
  [208, 'mfbb8UTy6S4', 'policy', 'Ethiopia Tracks Reforms To Boost AFCFTA Trade'],
  [207, 'pbJytbT_ByA', 'economics', 'Ethiopia Exports Up 65% Year-on-Year'],
  [206, 'VRgymFB7Io0', 'industries', 'Ethiopia To Host East Africa\'s Largest Fertilizer Plant'],
  [205, 'pAEtO9gHGrI', 'policy', 'Ethiopia Holds Interest Rates as Inflation Slows to 9.7%'],
  [204, 'oaPvd5VK5U8', 'economics', 'Ethiopia Secures $13 Billion in Investment Deals'],
  [203, '2R68Kkhsy3o', 'policy', 'Ethiopia Central bank Tightens Microfinance Deposit Rules'],
  [202, 'Z46NgnkfNXs', 'industries', 'Geopolitical Tension in the Middle East Drive African Energy Independence'],
  [201, 'oEowkNwGiLY', 'policy', 'AFCAFT Transitions From Negotiations to Full Implementation'],
];
export const VIDEO_TOPICS = [
  { id: 'c575528d-cffd-4d4e-9129-863e17f07058', youtubeId: 'mOqqJUZpqxY', topic: 'markets', title: 'Unlocking Private -Sector in Ethiopian Capital Market' },
  ...imported.map(([number, youtubeId, topic, title]) => ({ id: `00000000-0000-4000-8000-000000000${number}`, youtubeId, topic, title })),
];

export interface SampleArticle {
  key: string;
  kind: 'news' | 'opinion' | 'explainer';
  topic: string;
  title: string;
  summary: string;
  keyPoints: string[];
  body: string;
  level?: 'basics' | 'first' | 'further';
  writer?: string;
  /** YouTube ID of a real video about the same subject. Left out when that video is not in the database. */
  video?: string;
  terms: string[];
  figures: string[];
}
