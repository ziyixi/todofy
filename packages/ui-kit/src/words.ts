import { createContext, useContext } from 'react';

/** The languages the kit's own words come in (close, today, the calendar's months); an app's text is its own. */
export type KitLanguage = 'zh' | 'en';

export interface KitWords {
  close: string;
  remove: string;
  unselected: string;
  chooseDate: string;
  previousMonth: string;
  nextMonth: string;
  today: string;
  clear: string;
  hours: string;
  minutes: string;
  cancel: string;
  confirm: string;
  previousPage: string;
  nextPage: string;
  /** Between a control's name and its value in a trigger's name ("截止日期：12月12日" / "Due: Sat, Dec 12"). */
  colon: string;
  /** Weekday headers, Sunday first, and their full names. */
  weekdays: readonly string[];
  weekdayNames: readonly string[];
  /** A month's title ("2026年12月" / "December 2026"). */
  month: (year: number, month: number) => string;
  /** A day in words, the year only when it is not this year's ("12月12日 周六" / "Sat, Dec 12"). */
  day: (date: Date, withYear: boolean) => string;
}

const EN_MONTHS = [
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
const EN_WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const ZH_WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];

export const KIT_WORDS: Readonly<Record<KitLanguage, KitWords>> = {
  zh: {
    close: '关闭',
    remove: '移除',
    unselected: '未选择',
    chooseDate: '选择日期',
    previousMonth: '上个月',
    nextMonth: '下个月',
    today: '今天',
    clear: '清除',
    hours: '时',
    minutes: '分',
    cancel: '取消',
    confirm: '确定',
    previousPage: '上一页',
    nextPage: '下一页',
    colon: '：',
    weekdays: ZH_WEEKDAYS,
    weekdayNames: ZH_WEEKDAYS.map((day) => `周${day}`),
    month: (year, month) => `${String(year)}年${String(month)}月`,
    day: (date, withYear) =>
      `${withYear ? `${String(date.getFullYear())}年` : ''}${String(date.getMonth() + 1)}月${String(date.getDate())}日 周${ZH_WEEKDAYS[date.getDay()] ?? ''}`,
  },
  en: {
    close: 'Close',
    remove: 'Remove',
    unselected: 'None',
    chooseDate: 'Choose a date',
    previousMonth: 'Previous month',
    nextMonth: 'Next month',
    today: 'Today',
    clear: 'Clear',
    hours: 'hours',
    minutes: 'minutes',
    cancel: 'Cancel',
    confirm: 'OK',
    previousPage: 'Previous',
    nextPage: 'Next',
    colon: ': ',
    weekdays: EN_WEEKDAYS.map((day) => day.slice(0, 2)),
    weekdayNames: EN_WEEKDAYS,
    month: (year, month) => `${EN_MONTHS[month - 1] ?? ''} ${String(year)}`,
    day: (date, withYear) =>
      `${(EN_WEEKDAYS[date.getDay()] ?? '').slice(0, 3)}, ${(EN_MONTHS[date.getMonth()] ?? '').slice(0, 3)} ${String(date.getDate())}${withYear ? `, ${String(date.getFullYear())}` : ''}`,
  },
};

/** Set by KitProvider's `language`; Chinese without one. */
export const KitLanguageContext = createContext<KitLanguage>('zh');

/** The kit's own words in the language KitProvider was given. */
export function useKitWords(): KitWords {
  return KIT_WORDS[useContext(KitLanguageContext)];
}
