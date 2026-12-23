import type { SampleArticle } from './lists.ts';

/** The learning path: three explainers for each level, in this order. */
export const LEARN: SampleArticle[] = [
  {
    key: 'learn-basics-1', kind: 'explainer', level: 'basics', topic: 'economics', terms: ['inflation', 'interest', 'centralbank'], figures: ['bill'],
    title: 'What is inflation?',
    summary: 'Why the same basket of food costs more than last year, who feels it first and what can slow it down.',
    keyPoints: ['Inflation means that prices in general go up.', 'Your money buys less, even if the amount stays the same.', 'Slower inflation means that prices rise more slowly, not that they fall.'],
    body: `Imagine that you fill the same shopping basket every month. In it are flour, oil, soap and a bus ticket. Last year it cost 100 birr. This year it costs 110. Your basket has become 10 percent more expensive, and that is what people call inflation of 10 percent.

One product becoming dearer is not inflation. If only tomatoes go up after a bad harvest, that is a tomato problem. Inflation means that *most* prices rise.

## Why does it happen?

There are three common reasons:

- **Costs rise.** When fuel becomes dearer, moving every product costs more.
- **Many buyers, few goods.** When people want more than there is, sellers can ask for more.
- **Expectations.** If everyone believes that prices will rise, they raise their own prices early, and so it happens.

## Who feels it most?

People whose income stays the same feel it first. Families who spend most of their money on food feel it more than those who spend little of it there. Savers lose as well: 1,000 birr in a drawer is still 1,000 birr next year, but it buys less.

Some people gain. Somebody who borrowed at a fixed rate pays back with money that is worth less.

## What can be done?

A central bank can make borrowing more expensive. People and companies then spend less, and sellers find it harder to raise prices. This takes time, often a year or more, and it can slow down business too.

## A common mistake

If inflation falls from 10 percent to 5 percent, prices are **not** falling. They still rise, only more slowly. The basket that costs 110 birr now will cost about 115 next year, not 100.

**Try it:** write down the prices of five things you buy each week. Look again in three months.`,
  },
  {
    key: 'learn-basics-2', kind: 'explainer', level: 'basics', topic: 'finance', video: 'EpV-c4BO9G8', terms: ['interest', 'collateral', 'risk'], figures: ['bill', 'banks'],
    title: 'How does a bank loan work?',
    summary: 'Where the money comes from, what you really pay for it and which questions to ask before you sign.',
    keyPoints: ['Banks lend money that other people have saved.', 'Interest is the price you pay for using it.', 'Compare the total you give back, not only the rate.'],
    body: `A bank stands between two groups of people. Some have money that they do not need today. Others need money today and will have it later. The bank takes in savings from the first group and lends to the second.

It pays savers a little interest and asks borrowers for more. The difference pays for staff, buildings and loans that are never paid back.

## A simple example

You borrow 1,000 birr for one year at 12 percent interest. If you pay everything back at the end, you return 1,120 birr. The extra 120 is the price of having the money a year earlier.

Many loans are paid back in monthly parts instead. Then you owe less each month, and the total interest is lower, because you do not keep the whole sum for the whole year.

## What the bank wants to know

- **Can you pay?** It looks at your income and your other loans.
- **Will you pay?** It looks at how you handled loans before.
- **What if you cannot?** It may ask for something of value, such as a machine or a house. If you do not pay, the bank can take it.

A borrower who seems risky is asked for a higher rate, or is refused.

## Questions before you sign

1. How much do I give back in total, in birr?
2. Are there fees on top of the interest?
3. Can the rate change?
4. What happens if I pay late, or early?

If the person at the desk cannot answer all four in plain words, take the papers home first.

## When is a loan a good idea?

A loan helps most when it pays for something that brings in money, or that you will use for longer than you pay for it. It is a poor way to pay for things that are gone next week.`,
  },
  {
    key: 'learn-basics-3', kind: 'explainer', level: 'basics', topic: 'markets', video: 'xGSOv45pbJA', terms: ['share', 'dividend', 'risk'], figures: ['index'],
    title: 'What is a share?',
    summary: 'Owning a small piece of a company, explained with a bakery: how you can earn, and how you can lose.',
    keyPoints: ['A share is a small part of a company.', 'You earn if the company pays out profit or if the share becomes worth more.', 'You can also lose some or all of what you paid.'],
    body: `Imagine a bakery that wants to buy a bigger oven. It needs 100,000 birr. The owner could borrow the money. She could also divide the bakery into 100 equal parts and sell some of them.

Each part is a **share**. If you buy one, you own one hundredth of the bakery: the oven, the name and one hundredth of the profit that is paid out.

## Two ways to earn

**The company shares its profit.** At the end of a good year, the bakery may pay out 20,000 birr. You receive 200. This payment is called a dividend. The bakery may also decide to keep the money for a second shop.

**The share becomes worth more.** If the bakery grows, other people may want to own a part of it. You could sell yours for more than you paid.

## And ways to lose

If a better bakery opens across the road, fewer people will want your share, and its price falls. If the business closes, the share may become worthless. The good news is that you cannot lose more than you paid for it.

## Where are shares sold?

Large companies can have their shares listed on an exchange, which is a marketplace with strict rules. Buyers and sellers meet there every working day, and the price changes with each deal. The price is simply what the last buyer agreed to pay.

## Share or loan?

If you **lend** to the bakery, you receive a fixed amount, whether business is good or not. If you **own a part**, you receive more in good years and nothing in bad ones. A lender wants the bakery to survive. An owner wants it to grow.

**Remember:** only use money for shares that you will not need soon. Prices can stay low for a long time.`,
  },
  {
    key: 'learn-first-1', kind: 'explainer', level: 'first', topic: 'economics', video: '8rDsljMu8P0', terms: ['exchange', 'import', 'export'], figures: ['dollar', 'euro', 'pound'],
    title: 'Why does the price of a dollar change?',
    summary: 'A currency has a price like everything else. Here is who buys, who sells and why it matters at your corner shop.',
    keyPoints: ['An exchange rate is the price of one currency in another.', 'It moves when more people want to buy or to sell.', 'A weaker currency makes imports dearer and helps exporters.'],
    body: `A dollar is something that can be bought, just like a bag of sugar. Its price in birr is the exchange rate. When many people want dollars and few have them to sell, the price goes up.

## Who sells dollars?

- Companies that sold coffee or flowers abroad and were paid in dollars.
- Families who receive money from relatives in other countries.
- Visitors, and investors from abroad who want to build something here.

## Who buys them?

- Companies that bring in fuel, medicine, phones or machines.
- People who travel or study abroad.
- Anyone who has to pay back a loan in dollars.

If the second group needs more than the first group brings, dollars become scarce, and each one costs more birr. We say that the birr has become **weaker**.

## Why you feel it at the shop

Suppose that a phone costs 100 dollars. At 100 birr for a dollar, it costs 10,000 birr. If the dollar rises to 110 birr, the same phone costs 11,000. Nothing about the phone has changed.

Fuel works in the same way, and because fuel moves everything else, local goods can become dearer too.

## Is a weak currency bad?

It depends on where you stand. A grower who sells beans for 100 dollars now receives 11,000 birr instead of 10,000. An importer pays more. A country that wants to sell more abroad may not mind a slightly weaker currency, but sudden jumps make planning hard for everyone.

## Can the rate be fixed?

A central bank can use its own store of dollars to hold the price for a while. If the store runs low, that becomes difficult. In some places, a second, unofficial price then appears, which shows what people are really willing to pay.

**Look for:** the direction over several months, not the change since yesterday.`,
  },
  {
    key: 'learn-first-2', kind: 'explainer', level: 'first', topic: 'policy', video: '620vOAxshwo', terms: ['deficit', 'taxbase', 'bond'], figures: ['bond1', 'bond10'],
    title: 'How does a government budget work?',
    summary: 'A plan for one year of income and spending. Learn to read it like a household, and where that comparison stops.',
    keyPoints: ['A budget shows what a government wants to collect and spend.', 'When spending is higher, the gap is filled by borrowing.', 'What matters most is what the borrowed money is used for.'],
    body: `Once a year, a government writes down two lists. One says how much money it expects to collect. The other says what it wants to spend it on. Together they are called the budget.

## The income side

Most of the money comes from taxes: on what people earn, on what they buy, on company profits and on goods from abroad. Some comes from fees, state companies and support from other countries.

There are two ways to collect more. A government can raise the rate, or it can widen the **tax base**, which means that more people and companies pay their part.

## The spending side

Some costs return every year, such as teachers, nurses and medicine. Others build something that lasts, such as a road or a dam. Interest on old loans has to be paid as well, before anything else.

## The gap

Suppose that a state collects 90 and spends 100. The missing 10 is the deficit. It is usually covered by borrowing: from banks, from other countries or from people who buy government bonds.

Is that bad? Compare two families who borrow. One buys a mill, the other pays for a party. The debt is the same, but only one of them will find it easier to pay back.

## Where the comparison stops

A family cannot raise taxes, print money or plan for the next fifty years. A state can, and each of these has a price. Printing money, for example, can push up prices for all.

## How to read a budget

1. Look at the gap and compare it with last year.
2. See how much goes to interest.
3. Ask how much builds something new.
4. At the end of the year, compare the plan with what was really spent.

The fourth step is the one that is most often forgotten.`,
  },
  {
    key: 'learn-first-3', kind: 'explainer', level: 'first', topic: 'technology', terms: ['mobilemoney', 'liquidity', 'risk'], figures: ['banks'],
    title: 'How does mobile money work?',
    summary: 'No bank branch, no card, only a phone and an agent at the corner. Follow 100 birr from one town to another.',
    keyPoints: ['Your balance is a number that the provider promises to pay out.', 'Agents turn cash into phone money and back.', 'Your secret code is the key, so never share it.'],
    body: `Sara wants to send 100 birr to her brother in another town. She has no bank account, and neither has he. Both have a simple phone.

## Following the money

**Step 1: cash in.** Sara goes to an agent, often a small shop. She hands over 100 birr. The agent sends 100 from his own phone balance to hers.

**Step 2: send.** She chooses her brother's number, types the amount and confirms with her secret code. Both receive a message within seconds.

**Step 3: cash out.** Her brother visits an agent in his town, sends 100 from his balance and receives notes. He may pay a small fee.

No cash has travelled between the two towns. Only the numbers have changed.

## Where is the real money?

For each birr on a phone, the provider should keep one real birr safe at a bank. That way everyone can be paid out, even if many ask on the same day. In most countries, rules require this and somebody checks.

## Why agents matter

An agent needs both cash and phone balance. On market day, everyone may want cash, and he runs out. In the evening, it may be the other way round. Good agents plan for this, and it is why you sometimes hear "come back in an hour".

## Staying safe

- Never tell anyone your code. Real staff do not ask for it.
- Read the name before you confirm. A wrong number is hard to take back.
- If a message says that you have won something, you have not.
- Check your balance yourself instead of trusting a message.

## What comes next

Once payments leave a record, other services can follow, such as savings, small loans and insurance. They can be useful. They also mean that a company knows a lot about your spending, so ask what it does with that knowledge.`,
  },
  {
    key: 'learn-further-1', kind: 'explainer', level: 'further', topic: 'finance', terms: ['cashflow', 'margin', 'workingcapital'], figures: ['banks', 'makers'],
    title: 'How to read a company\'s numbers in ten minutes',
    summary: 'Three short tables tell you most of what you need. Learn what each one answers, with a furniture maker as the example.',
    keyPoints: ['The profit table shows if the company earns money.', 'The cash table shows if it can pay its bills.', 'The balance table shows what it owns and what it owes.'],
    body: `Company reports look difficult because they are long. The heart of every report is three tables, and each one answers a single question. Let us use an invented furniture maker.

## 1. Does it earn money?

The **profit table** covers one year. At the top are sales, say 1,000. Below that, costs are taken away step by step: wood, wages, rent, interest and tax. At the bottom is what remains, say 80.

Divide 80 by 1,000 and you get the profit margin: 8 percent. Compare it with the year before and with other furniture makers. A margin that shrinks while sales grow is a warning. The company may be buying customers with prices that are too low.

## 2. Can it pay its bills?

The **cash table** shows money that really moved. Our company may report a profit of 80 while its bank account is empty, because customers have not paid yet.

If profit is good for years and cash is not, ask why. It is one of the oldest signs of trouble.

## 3. What does it own and owe?

The **balance table** is a photograph of one day. On one side are the things the company owns, such as machines, stock and money. On the other side is where they came from: loans, or the owners themselves.

Look at the loans that must be paid within a year and compare them with the cash and stock at hand. If the loans are larger, the company depends on somebody being patient.

## The ten-minute plan

1. Sales: up or down over three years?
2. Margin: stable or shrinking?
3. Cash from daily business: does it follow the profit?
4. Loans: how much is due soon?
5. Notes: read the part about risks, and look for anything that changed.

Numbers tell you what happened and rarely why. Write down two questions and look for the answers in the text.`,
  },
  {
    key: 'learn-further-2', kind: 'explainer', level: 'further', topic: 'markets', video: '51Un0C2o1B0', terms: ['bond', 'yield', 'interest'], figures: ['bill', 'bond1', 'bond10'],
    title: 'Why do bond prices fall when interest rates rise?',
    summary: 'It sounds like a riddle and is only a sum. One example with two bonds makes it clear.',
    keyPoints: ['A bond pays a fixed amount until its last day.', 'When new bonds pay more, old ones must become cheaper to find a buyer.', 'The longer a bond still runs, the more its price moves.'],
    body: `A bond is a loan that can be sold to somebody else. You lend 1,000 birr. Each year you receive a fixed payment, and on the last day you get your 1,000 back.

## The sum

You buy a one-year bond that pays 10 percent. In one year you will receive 1,100 birr.

The next morning, rates rise. New one-year bonds pay 12 percent, so 1,000 birr now grows to 1,120. You want to sell your old bond. Who would pay 1,000 for it, when the same money earns more elsewhere?

A buyer will pay only as much as makes the two equal. That is 1,100 divided by 1.12, or about 982 birr. **The rate went up, so the price of your bond went down.** If rates had fallen to 8 percent, you could have sold it for about 1,019.

## What yield means

The payment printed on the bond never changes. The **yield** is what a buyer earns at today's price. The person who pays 982 and receives 1,100 earns 12 percent. Price and yield are two ends of the same seesaw.

## Why time matters

With a one-year bond, the buyer misses out on better interest for a single year. With a ten-year bond it is ten years, so the price has to fall much further. This is why long bonds move more, and why they usually pay more.

## If you keep it

Someone who holds a bond until the last day receives what was promised, as long as the borrower can pay. Price changes matter to those who need to sell earlier.

## Reading the news

When you hear that "yields fell", prices went up, and people were keen to buy. When "yields jumped", buyers wanted more pay for waiting, or they were worried about being paid at all. Ask which of the two it was.`,
  },
  {
    key: 'learn-further-3', kind: 'explainer', level: 'further', topic: 'industries', video: 'VRgymFB7Io0', terms: ['valuechain', 'margin', 'export'], figures: ['coffee', 'makers'],
    title: 'What is a value chain, and who earns most in it?',
    summary: 'From a bean on a hill to a cup in a city: follow the money through each step and see why the last ones often pay best.',
    keyPoints: ['Every step adds value, cost and risk.', 'Steps that few others can do usually earn more.', 'Doing more steps at home needs skill, power and customers.'],
    body: `A cup of coffee in a city may cost as much as a grower receives for a whole basket of fruit. Where does the rest go? To find out, follow the bean.

## The steps

1. **Growing** and picking the fruit.
2. **Washing and drying** the beans.
3. **Sorting and moving** them to a port.
4. **Shipping** them to another country.
5. **Roasting and packing**.
6. **Selling** them, by the bag or by the cup.

This row of steps is the value chain. At every step, someone adds work, and the price goes up.

## Suppose the cup costs 100

In an invented example, the split could look like this: 8 for growing, 5 for washing and transport, 7 for shipping and trade, 20 for roasting and packing, and 60 for the café.

The café does not simply pocket 60. It pays rent, wages, milk and power. The *profit* in each step is much smaller than the *price* that it adds. Those two are often mixed up.

## Who has the strong position?

Ask how many others could do the same job. Millions of farms sell raw beans that look alike, so buyers can choose. A brand that people ask for by name is hard to replace. The harder a step is to copy, the more it can charge.

## Moving along the chain

Many countries want to do more of the steps themselves. That can create jobs, but it takes more than a machine:

- steady electricity and clean water,
- packaging that meets the rules of the buyer,
- customers who know and trust the name,
- money to wait until they pay.

Sometimes the better way is to do an early step *better*. Beans that are sorted with care and can be traced to one farm may earn more than an unknown roasted coffee.

**Try it:** choose a product in your kitchen and list its steps. Which one happens near you?`,
  },
];
