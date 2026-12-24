/**
 * @module src/holidays
 *
 * US holidays for the WebUI holiday picker. The gate stores only month/day (no year and no name), so names are never
 * persisted: fixed-date holidays keep the same M/D every year, while floating US holidays (MLK Day, Presidents' Day,
 * Memorial Day, Labor Day, Columbus Day, Thanksgiving) are computed for a selected calendar year.
 */
export interface Holiday {
  name: string;
  month: number;
  day: number;
}

export const FIXED_HOLIDAYS: Holiday[] = [
  { name: "New Year's Day", month: 1, day: 1 },
  { name: 'Valentine’s Day', month: 2, day: 14 },
  { name: "St. Patrick's Day", month: 3, day: 17 },
  { name: 'Juneteenth', month: 6, day: 19 },
  { name: 'Independence Day', month: 7, day: 4 },
  { name: 'Halloween', month: 10, day: 31 },
  { name: 'Veterans Day', month: 11, day: 11 },
  { name: 'Christmas Eve', month: 12, day: 24 },
  { name: 'Christmas Day', month: 12, day: 25 },
  { name: "New Year's Eve", month: 12, day: 31 },
];
