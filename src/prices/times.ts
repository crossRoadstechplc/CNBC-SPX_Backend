// When the automatic rounds are due. All of it follows from the two times in the database and the clock, so a restart changes nothing.
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Addis Ababa is always UTC+3. */
const at = (now: number, hour: number) => Math.floor((now + 3 * HOUR) / DAY) * DAY + (hour - 3) * HOUR;

const FIRST_HOUR = { main: 9, share: 17 };
export type Group = keyof typeof FIRST_HOUR;
/** Later tries for outlets that had nothing new in the morning. They start at these times to the second, which is how they are recognised. */
const LATER_HOURS = [11, 13, 15, 17];
/** A timer is never exact, and the server may have been busy. */
const GRACE = 5 * 60_000;

/** After a round that was cut short, or in which no outlet could be read. Never one of the times of a later try. */
export const inAnHour = (now: number) => {
  const next = now + HOUR;
  return next % 1000 ? next : next + 1;
};
export const tomorrow = (now: number, group: Group) => at(now, FIRST_HOUR[group]) + DAY;
/** The next later try of today, at least an hour from now, or else tomorrow's round. */
export const laterOrTomorrow = (now: number) => LATER_HOURS.map((h) => at(now, h)).find((t) => t >= now + HOUR) ?? tomorrow(now, 'main');

/** Not before the hour of the group, whatever the database says: a time from long ago does not start a round in the night. */
export const dueAt = (next: number, now: number, group: Group) => Math.max(next, at(now, FIRST_HOUR[group]));

/** What is due now. `missed`: a later try whose day of work is over, so that only tomorrow's round is left. */
export function whatIsDue(next: number, now: number, group: Group): 'nothing' | 'round' | 'later' | 'missed' {
  if (dueAt(next, now, group) > now) return 'nothing';
  if (group !== 'main' || !LATER_HOURS.some((h) => at(now, h) === next)) return 'round';
  return now <= at(now, LATER_HOURS.at(-1)!) + GRACE ? 'later' : 'missed';
}
