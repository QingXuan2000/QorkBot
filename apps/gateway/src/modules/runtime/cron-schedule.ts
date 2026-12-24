import { CronExpressionParser } from 'cron-parser';

/** Five fields: minute hour day-of-month month day-of-week. */
export function parseCron(expression: string, timezone = 'UTC') {
  const normalized = expression.trim().replace(/\s+/g, ' ');
  if (normalized.length > 120 || normalized.split(' ').length !== 5 || !timezone || timezone.length > 100) {
    throw new TypeError('A five-field Cron expression and valid time zone are required.');
  }
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezone }).format(0);
    CronExpressionParser.parse(normalized, { tz: timezone }).next();
  } catch {
    throw new TypeError('Invalid Cron expression or time zone.');
  }
  return { expression: normalized, timezone };
}

export function nextCronTime(expression: string, timezone: string, after: number): number {
  return CronExpressionParser.parse(expression, { currentDate: new Date(after), tz: timezone }).next().getTime();
}

export function previousCronTime(expression: string, timezone: string, at: number): number {
  // Cron occurrences have second precision; prev() is exclusive.
  return CronExpressionParser.parse(expression, { currentDate: new Date(at + 1), tz: timezone }).prev().getTime();
}
