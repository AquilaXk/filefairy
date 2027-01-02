import type { ReactNode } from 'react';
import type { AppLocale } from '@/i18n/routing';
import type { FormatCategory } from '@/lib/types';
import type enMessages from '../../../messages/en.json';

export type { AppLocale };

export type Messages = typeof enMessages & {
  formatDescriptions: Record<string, string>;
  formatCategories: Record<FormatCategory, string>;
  dashboard: typeof enMessages.dashboard & {
    header: typeof enMessages.dashboard.header & {
      providers: typeof enMessages.dashboard.header.providers & {
        github: string;
      };
    };
  };
};

type IsPlainRecord<T> = T extends Record<string, unknown>
  ? T extends readonly unknown[] | Date | ((...args: never[]) => unknown)
    ? false
    : true
  : false;

export type NestedKeyOf<ObjectType> = ObjectType extends Record<string, unknown>
  ? {
      [Key in keyof ObjectType & string]: string extends Key
        ? Key
        : IsPlainRecord<ObjectType[Key]> extends true
          ? Key | `${Key}.${NestedKeyOf<ObjectType[Key]>}`
          : Key;
    }[keyof ObjectType & string]
  : never;

export type NestedValueOf<T, Path extends string> = Path extends `${infer Head}.${infer Rest}`
  ? Head extends keyof T
    ? NestedValueOf<T[Head], Rest>
    : never
  : Path extends keyof T
    ? T[Path]
    : never;

export type NamespaceKeys<T, Keys extends string> = Keys extends unknown
  ? NestedValueOf<T, Keys> extends string
    ? never
    : Keys
  : never;

export type MessageKeys<T, Keys extends string> = Keys extends unknown
  ? NestedValueOf<T, Keys> extends string
    ? Keys
    : never
  : never;

export type AllNamespaceKeys = NamespaceKeys<Messages, NestedKeyOf<Messages>>;

type SubMessagesOf<NestedKey extends AllNamespaceKeys | undefined> = NestedKey extends AllNamespaceKeys
  ? NestedValueOf<Messages, NestedKey>
  : Messages;

export type TranslationValue = string | number | Date | boolean | null | undefined;
export type TranslationValues = Record<string, TranslationValue>;
export type RichTagRenderer = (chunks: ReactNode) => ReactNode;
export type RichTranslationValues = Record<string, TranslationValue | RichTagRenderer>;

export interface Translator<NestedKey extends AllNamespaceKeys | undefined = undefined> {
  (
    key: MessageKeys<SubMessagesOf<NestedKey>, NestedKeyOf<SubMessagesOf<NestedKey>>>,
    values?: TranslationValues
  ): string;
  rich(
    key: MessageKeys<SubMessagesOf<NestedKey>, NestedKeyOf<SubMessagesOf<NestedKey>>>,
    values?: RichTranslationValues
  ): ReactNode;
  has(key: string): boolean;
  raw(key: MessageKeys<SubMessagesOf<NestedKey>, NestedKeyOf<SubMessagesOf<NestedKey>>>): unknown;
}

export interface RelativeTimeFormatOptions extends Intl.RelativeTimeFormatOptions {
  now?: Date | number;
  unit?: Intl.RelativeTimeFormatUnit;
}

export interface Formatter {
  number(value: number | bigint, options?: Intl.NumberFormatOptions): string;
  dateTime(value: Date | number, options?: Intl.DateTimeFormatOptions): string;
  relativeTime(date: Date | number, options?: RelativeTimeFormatOptions): string;
  list(value: Iterable<string>, options?: Intl.ListFormatOptions): string;
}

export interface IntlProviderProps {
  locale?: string;
  messages?: Partial<Messages> | Record<string, unknown>;
  timeZone?: string;
  now?: Date;
  children?: ReactNode;
}
