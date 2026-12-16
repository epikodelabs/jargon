import { BinaryCodecError } from './errors.js';

export interface ObjectSchema<T extends object> {
  readonly fields: readonly (keyof T & string)[];
  readonly version: number;
}

export function defineSchema<T extends object>(fields: readonly (keyof T & string)[], version = 1): ObjectSchema<T> {
  if (!Number.isInteger(version) || version < 0 || version > 0xffff) throw new BinaryCodecError('Schema version must be uint16');
  if (new Set(fields).size !== fields.length) throw new BinaryCodecError('Schema contains duplicate fields');
  return Object.freeze({ fields: Object.freeze([...fields]), version });
}

export function inferFields(value: object): string[] {
  const fields: string[] = [];
  for (const key in value) {
    if (Object.hasOwn(value, key)) fields.push(key);
  }
  return fields;
}
