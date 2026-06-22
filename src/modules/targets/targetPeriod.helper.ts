import { PeriodType } from '@/modules/targets/targets.interface';

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

/**
 * Indian financial-year aware period helper.
 * Monthly:    calendar month (1-12) within calendar year.
 * Quarterly:  FY quarters — Q1 = Apr-Jun, Q2 = Jul-Sep, Q3 = Oct-Dec, Q4 = Jan-Mar (year+1).
 *             `year` here is the FY start year (FY 2026-27 → 2026).
 * Yearly:     Apr {year} → Mar {year+1}.
 *
 * All ranges are UTC, inclusive at both ends (end is 23:59:59.999 of last day).
 */
export const getPeriodRange = ({
  type,
  year,
  month,
  quarter,
}: {
  type: PeriodType;
  year: number;
  month?: number;
  quarter?: number;
}): { startDate: Date; endDate: Date } => {
  if (type === 'monthly') {
    if (!month) throw new Error('month required for monthly period');
    return {
      startDate: new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0)),
      endDate: new Date(Date.UTC(year, month, 0, 23, 59, 59, 999)),
    };
  }

  if (type === 'quarterly') {
    if (!quarter) throw new Error('quarter required for quarterly period');
    // Q1 starts in April, Q4 spans Jan-Mar of FY year+1
    if (quarter === 1) {
      return {
        startDate: new Date(Date.UTC(year, 3, 1, 0, 0, 0, 0)),
        endDate: new Date(Date.UTC(year, 6, 0, 23, 59, 59, 999)),
      };
    }
    if (quarter === 2) {
      return {
        startDate: new Date(Date.UTC(year, 6, 1, 0, 0, 0, 0)),
        endDate: new Date(Date.UTC(year, 9, 0, 23, 59, 59, 999)),
      };
    }
    if (quarter === 3) {
      return {
        startDate: new Date(Date.UTC(year, 9, 1, 0, 0, 0, 0)),
        endDate: new Date(Date.UTC(year, 12, 0, 23, 59, 59, 999)),
      };
    }
    // Q4: Jan-Mar of (year+1)
    return {
      startDate: new Date(Date.UTC(year + 1, 0, 1, 0, 0, 0, 0)),
      endDate: new Date(Date.UTC(year + 1, 3, 0, 23, 59, 59, 999)),
    };
  }

  // yearly: FY Apr {year} → Mar {year+1}
  return {
    startDate: new Date(Date.UTC(year, 3, 1, 0, 0, 0, 0)),
    endDate: new Date(Date.UTC(year + 1, 3, 0, 23, 59, 59, 999)),
  };
};

export const getPeriodLabel = ({
  type,
  year,
  month,
  quarter,
}: {
  type: PeriodType;
  year: number;
  month?: number;
  quarter?: number;
}): string => {
  if (type === 'monthly' && month) {
    return `${MONTHS[month - 1]} ${year}`;
  }
  if (type === 'quarterly' && quarter) {
    const fyLabel = `FY ${year}-${String((year + 1) % 100).padStart(2, '0')}`;
    return `Q${quarter} ${fyLabel}`;
  }
  // yearly
  return `FY ${year}-${String((year + 1) % 100).padStart(2, '0')}`;
};

export const getPriorPeriod = ({
  type,
  year,
  month,
  quarter,
}: {
  type: PeriodType;
  year: number;
  month?: number;
  quarter?: number;
}): { type: PeriodType; year: number; month?: number; quarter?: number } => {
  if (type === 'monthly' && month) {
    if (month === 1) return { type, year: year - 1, month: 12 };
    return { type, year, month: month - 1 };
  }
  if (type === 'quarterly' && quarter) {
    if (quarter === 1) return { type, year: year - 1, quarter: 4 };
    return { type, year, quarter: quarter - 1 };
  }
  return { type, year: year - 1 };
};

export const daysInRange = (startDate: Date, endDate: Date): number => {
  const ms = endDate.getTime() - startDate.getTime();
  return Math.round(ms / (1000 * 60 * 60 * 24)) + 1;
};

export const daysElapsedInRange = (
  startDate: Date,
  endDate: Date,
  now: Date = new Date(),
): number => {
  if (now < startDate) return 0;
  if (now > endDate) return daysInRange(startDate, endDate);
  const ms = now.getTime() - startDate.getTime();
  return Math.max(1, Math.ceil(ms / (1000 * 60 * 60 * 24)));
};
