/**
 * Core Packet Decoder Engine - strictly bounded packet reader.
 *
 * Every read is bounds-checked: when fewer than the requested bytes are
 * available the reader marks itself truncated, consumes all remaining
 * bytes and returns a partial / zero value, so no `while (!isEOF)` loop
 * can ever spin forever and no field length is ever fabricated.
 */

import type { ChecksumStatus, ParsedField } from './types';
import {
  bytesToHex,
  bytesToIPv4,
  bytesToIPv6,
  bytesToMac,
  bytesToString,
  toHex,
} from './utils';

export interface FieldOptions {
  displayValue?: (val: number) => string;
  description?: string;
  children?: ParsedField[];
  tags?: string[];
  isError?: boolean;
}

export interface BigFieldOptions {
  displayValue?: (val: bigint) => string;
  description?: string;
  children?: ParsedField[];
  tags?: string[];
  isError?: boolean;
}

export interface CustomFieldOptions {
  description?: string;
  children?: ParsedField[];
  bitOffset?: number;
  bitLength?: number;
  tags?: string[];
  isError?: boolean;
  checksumStatus?: ChecksumStatus;
}

export class PacketReader {
  public readonly buffer: Uint8Array;
  /** Absolute offset of this reader's buffer[0] inside the whole packet. */
  public readonly baseOffset: number;
  private _cursor: number;
  private _truncated: boolean;
  private _fields: ParsedField[];

  constructor(buffer: Uint8Array, baseOffset = 0) {
    this.buffer = buffer;
    this.baseOffset = Math.max(0, baseOffset);
    this._cursor = 0;
    this._truncated = false;
    this._fields = [];
  }

  /** Cursor position relative to this reader's buffer. */
  get cursor(): number {
    return this._cursor;
  }

  /** Cursor position as absolute packet offset. */
  get absoluteOffset(): number {
    return this.baseOffset + this._cursor;
  }

  get remaining(): number {
    return Math.max(0, this.buffer.length - this._cursor);
  }

  get isEOF(): boolean {
    return this._cursor >= this.buffer.length;
  }

  get length(): number {
    return this.buffer.length;
  }

  get truncated(): boolean {
    return this._truncated;
  }

  get fields(): ParsedField[] {
    return this._fields;
  }

  /** Absolute seek (clamped to the buffer). */
  seek(position: number): this {
    this._cursor = Math.max(0, Math.min(position, this.buffer.length));
    return this;
  }

  /** Skip forward; overruns mark the reader truncated. */
  skip(bytes: number): this {
    const target = Math.max(0, Math.min(this._cursor + bytes, this.buffer.length));
    if (target - this._cursor < bytes) this._truncated = true;
    this._cursor = target;
    return this;
  }

  private take(count: number): number {
    const avail = Math.min(Math.max(0, count), this.buffer.length - this._cursor);
    if (avail < count) this._truncated = true;
    this._cursor += avail;
    return avail;
  }

  private byteAt(pos: number): number {
    return pos >= 0 && pos < this.buffer.length ? (this.buffer[pos] ?? 0) & 0xff : 0;
  }

  // ------------------------------------------------------------------
  // Peeking (never advances, never marks truncated)
  // ------------------------------------------------------------------

  peekUint8(offset = 0): number {
    return this.byteAt(this._cursor + offset);
  }

  peekUint16(offset = 0): number {
    const pos = this._cursor + offset;
    if (pos < 0 || pos + 2 > this.buffer.length) return 0;
    return (this.byteAt(pos) << 8) | this.byteAt(pos + 1);
  }

  peekUint24(offset = 0): number {
    const pos = this._cursor + offset;
    if (pos < 0 || pos + 3 > this.buffer.length) return 0;
    return (this.byteAt(pos) << 16) | (this.byteAt(pos + 1) << 8) | this.byteAt(pos + 2);
  }

  peekUint32(offset = 0): number {
    const pos = this._cursor + offset;
    if (pos < 0 || pos + 4 > this.buffer.length) return 0;
    return (
      ((this.byteAt(pos) << 24) >>> 0) |
      (this.byteAt(pos + 1) << 16) |
      (this.byteAt(pos + 2) << 8) |
      this.byteAt(pos + 3)
    ) >>> 0;
  }

  peekBytes(length: number, offset = 0): Uint8Array {
    const pos = Math.max(0, this._cursor + offset);
    return this.buffer.subarray(pos, Math.min(Math.max(0, pos + length), this.buffer.length));
  }

  // ------------------------------------------------------------------
  // Bounded primitive reads (cursor ALWAYS advances to EOF on overrun)
  // ------------------------------------------------------------------

  readUint8(): number {
    if (this.remaining === 0) {
      this._truncated = true;
      return 0;
    }
    return this.byteAt(this._cursor++);
  }

  readInt8(): number {
    const val = this.readUint8();
    return val >= 0x80 ? val - 0x100 : val;
  }

  readUint16(): number {
    const avail = this.take(2);
    const b0 = avail >= 1 ? this.byteAt(this._cursor - avail) : 0;
    const b1 = avail >= 2 ? this.byteAt(this._cursor - avail + 1) : 0;
    return (b0 << 8) | b1;
  }

  readUint16LE(): number {
    const avail = this.take(2);
    const b0 = avail >= 1 ? this.byteAt(this._cursor - avail) : 0;
    const b1 = avail >= 2 ? this.byteAt(this._cursor - avail + 1) : 0;
    return b0 | (b1 << 8);
  }

  readInt16(): number {
    const val = this.readUint16();
    return val >= 0x8000 ? val - 0x10000 : val;
  }

  readUint24(): number {
    const avail = this.take(3);
    const b0 = avail >= 1 ? this.byteAt(this._cursor - avail) : 0;
    const b1 = avail >= 2 ? this.byteAt(this._cursor - avail + 1) : 0;
    const b2 = avail >= 3 ? this.byteAt(this._cursor - avail + 2) : 0;
    return (b0 << 16) | (b1 << 8) | b2;
  }

  readInt24(): number {
    const val = this.readUint24();
    return val >= 0x800000 ? val - 0x1000000 : val;
  }

  readUint32(): number {
    const avail = this.take(4);
    const start = this._cursor - avail;
    const b0 = avail >= 1 ? this.byteAt(start) : 0;
    const b1 = avail >= 2 ? this.byteAt(start + 1) : 0;
    const b2 = avail >= 3 ? this.byteAt(start + 2) : 0;
    const b3 = avail >= 4 ? this.byteAt(start + 3) : 0;
    return (((b0 << 24) >>> 0) | (b1 << 16) | (b2 << 8) | b3) >>> 0;
  }

  readUint32LE(): number {
    const avail = this.take(4);
    const start = this._cursor - avail;
    const b0 = avail >= 1 ? this.byteAt(start) : 0;
    const b1 = avail >= 2 ? this.byteAt(start + 1) : 0;
    const b2 = avail >= 3 ? this.byteAt(start + 2) : 0;
    const b3 = avail >= 4 ? this.byteAt(start + 3) : 0;
    return (b0 | (b1 << 8) | (b2 << 16) | ((b3 << 24) >>> 0)) >>> 0;
  }

  readInt32(): number {
    const val = this.readUint32();
    return val >= 0x80000000 ? val - 0x100000000 : val;
  }

  readUint64(): bigint {
    const avail = this.take(8);
    const start = this._cursor - avail;
    let val = 0n;
    for (let i = 0; i < avail; i++) {
      val = (val << 8n) | BigInt(this.byteAt(start + i));
    }
    return val;
  }

  readInt64(): bigint {
    const avail = this.take(8);
    const start = this._cursor - avail;
    let val = 0n;
    for (let i = 0; i < avail; i++) {
      val = (val << 8n) | BigInt(this.byteAt(start + i));
    }
    if (avail === 8 && val >= 0x8000000000000000n) {
      return val - 0x10000000000000000n;
    }
    return val;
  }

  readBytes(length: number): Uint8Array {
    const start = this._cursor;
    const avail = this.take(Math.max(0, length));
    return this.buffer.subarray(start, start + avail);
  }

  readRemaining(): Uint8Array {
    return this.readBytes(this.remaining);
  }

  readMac(): string {
    return bytesToMac(this.readBytes(6));
  }

  readIPv4(): string {
    return bytesToIPv4(this.readBytes(4));
  }

  readIPv6(): string {
    return bytesToIPv6(this.readBytes(16));
  }

  readString(length: number): string {
    return bytesToString(this.readBytes(Math.max(0, length)));
  }

  readNullTerminatedString(maxLength = 256): string {
    const start = this._cursor;
    let end = start;
    while (
      end < this.buffer.length &&
      end - start < Math.max(0, maxLength) &&
      this.buffer[end] !== 0
    ) {
      end++;
    }
    const bytes = this.buffer.subarray(start, end);
    const hasTerminator = end < this.buffer.length && this.buffer[end] === 0;
    this._cursor = hasTerminator ? end + 1 : end;
    return bytesToString(bytes);
  }

  /**
   * Read a bit field using MSB-0 numbering (bit 0 = MSB of byte 0).
   * byteOffset is relative to the current cursor and the cursor does NOT
   * advance; overruns mark the reader truncated and return partial bits.
   */
  readBits(byteOffset: number, bitOffset: number, bitLength: number): number {
    if (bitLength <= 0) return 0;
    const startByte = this._cursor + Math.max(0, byteOffset);
    let value = 0;
    for (let i = 0; i < bitLength; i++) {
      const bitPos = Math.max(0, bitOffset) + i;
      const pos = startByte + (bitPos >> 3);
      if (pos >= this.buffer.length) {
        this._truncated = true;
        break;
      }
      const bit = ((this.buffer[pos] ?? 0) >> (7 - (bitPos & 7))) & 1;
      value = (value << 1) | bit;
    }
    return value >>> 0;
  }

  // ------------------------------------------------------------------
  // Field helpers (actual length always recorded, truncation flagged)
  // ------------------------------------------------------------------

  private pushTruncatedField(
    field: ParsedField,
    actualLength: number,
    expectedLength: number,
  ): ParsedField {
    if (actualLength < expectedLength) {
      field.isError = true;
      field.tags = [...(field.tags ?? []), 'Truncated'];
    }
    this._fields.push(field);
    return field;
  }

  addField(field: ParsedField): this {
    this._fields.push(field);
    return this;
  }

  fieldUint8(name: string, options?: FieldOptions): number {
    const offset = this.absoluteOffset;
    const val = this.readUint8();
    const actual = this.absoluteOffset - offset;
    this.pushTruncatedField(
      {
        name,
        value: val,
        displayValue: options?.displayValue ? options.displayValue(val) : `${val} (${toHex(val, 2)})`,
        description: options?.description,
        offset,
        length: actual,
        children: options?.children,
        tags: options?.tags,
        isError: options?.isError,
      },
      actual,
      1,
    );
    return val;
  }

  fieldUint16(name: string, options?: FieldOptions): number {
    const offset = this.absoluteOffset;
    const val = this.readUint16();
    const actual = this.absoluteOffset - offset;
    this.pushTruncatedField(
      {
        name,
        value: val,
        displayValue: options?.displayValue ? options.displayValue(val) : `${val} (${toHex(val, 4)})`,
        description: options?.description,
        offset,
        length: actual,
        children: options?.children,
        tags: options?.tags,
        isError: options?.isError,
      },
      actual,
      2,
    );
    return val;
  }

  fieldUint16LE(name: string, options?: FieldOptions): number {
    const offset = this.absoluteOffset;
    const val = this.readUint16LE();
    const actual = this.absoluteOffset - offset;
    this.pushTruncatedField(
      {
        name,
        value: val,
        displayValue: options?.displayValue ? options.displayValue(val) : `${val} (${toHex(val, 4)} LE)`,
        description: options?.description,
        offset,
        length: actual,
        children: options?.children,
        tags: options?.tags,
        isError: options?.isError,
      },
      actual,
      2,
    );
    return val;
  }

  fieldUint24(name: string, options?: FieldOptions): number {
    const offset = this.absoluteOffset;
    const val = this.readUint24();
    const actual = this.absoluteOffset - offset;
    this.pushTruncatedField(
      {
        name,
        value: val,
        displayValue: options?.displayValue ? options.displayValue(val) : `${val} (${toHex(val, 6)})`,
        description: options?.description,
        offset,
        length: actual,
        children: options?.children,
        tags: options?.tags,
        isError: options?.isError,
      },
      actual,
      3,
    );
    return val;
  }

  fieldUint32(name: string, options?: FieldOptions): number {
    const offset = this.absoluteOffset;
    const val = this.readUint32();
    const actual = this.absoluteOffset - offset;
    this.pushTruncatedField(
      {
        name,
        value: val,
        displayValue: options?.displayValue ? options.displayValue(val) : `${val} (${toHex(val, 8)})`,
        description: options?.description,
        offset,
        length: actual,
        children: options?.children,
        tags: options?.tags,
        isError: options?.isError,
      },
      actual,
      4,
    );
    return val;
  }

  fieldUint32LE(name: string, options?: FieldOptions): number {
    const offset = this.absoluteOffset;
    const val = this.readUint32LE();
    const actual = this.absoluteOffset - offset;
    this.pushTruncatedField(
      {
        name,
        value: val,
        displayValue: options?.displayValue ? options.displayValue(val) : `${val} (${toHex(val, 8)} LE)`,
        description: options?.description,
        offset,
        length: actual,
        children: options?.children,
        tags: options?.tags,
        isError: options?.isError,
      },
      actual,
      4,
    );
    return val;
  }

  fieldUint64(name: string, options?: BigFieldOptions): bigint {
    const offset = this.absoluteOffset;
    const val = this.readUint64();
    const actual = this.absoluteOffset - offset;
    this.pushTruncatedField(
      {
        name,
        value: val,
        displayValue: options?.displayValue ? options.displayValue(val) : toHex(val, 16),
        description: options?.description,
        offset,
        length: actual,
        children: options?.children,
        tags: options?.tags,
        isError: options?.isError,
      },
      actual,
      8,
    );
    return val;
  }

  fieldMac(name: string, description?: string): string {
    const offset = this.absoluteOffset;
    const mac = this.readMac();
    const actual = this.absoluteOffset - offset;
    this.pushTruncatedField(
      { name, value: mac, displayValue: mac, description, offset, length: actual },
      actual,
      6,
    );
    return mac;
  }

  fieldIPv4(name: string, description?: string): string {
    const offset = this.absoluteOffset;
    const ip = this.readIPv4();
    const actual = this.absoluteOffset - offset;
    this.pushTruncatedField(
      { name, value: ip, displayValue: ip, description, offset, length: actual },
      actual,
      4,
    );
    return ip;
  }

  fieldIPv6(name: string, description?: string): string {
    const offset = this.absoluteOffset;
    const ip = this.readIPv6();
    const actual = this.absoluteOffset - offset;
    this.pushTruncatedField(
      { name, value: ip, displayValue: ip, description, offset, length: actual },
      actual,
      16,
    );
    return ip;
  }

  fieldBytes(name: string, length: number, description?: string): Uint8Array {
    const offset = this.absoluteOffset;
    const bytes = this.readBytes(length);
    const actual = this.absoluteOffset - offset;
    this.pushTruncatedField(
      {
        name,
        value: bytes,
        displayValue: bytesToHex(bytes),
        description,
        offset,
        length: actual,
      },
      actual,
      Math.max(0, length),
    );
    return bytes;
  }

  fieldString(name: string, length: number, description?: string): string {
    const offset = this.absoluteOffset;
    const str = this.readString(length);
    const actual = this.absoluteOffset - offset;
    this.pushTruncatedField(
      { name, value: str, displayValue: str, description, offset, length: actual },
      actual,
      Math.max(0, length),
    );
    return str;
  }

  /** Compose a custom field (bit fields, derived values, sub-structures). */
  customField(
    name: string,
    value: unknown,
    displayValue: string,
    offset: number,
    length: number,
    options?: CustomFieldOptions,
  ): ParsedField {
    const field: ParsedField = {
      name,
      value,
      displayValue,
      description: options?.description,
      offset,
      length,
      bitOffset: options?.bitOffset,
      bitLength: options?.bitLength,
      children: options?.children,
      tags: options?.tags,
      isError: options?.isError,
      checksumStatus: options?.checksumStatus,
    };
    this._fields.push(field);
    return field;
  }

  /**
   * Clean delegation: a NEW reader at the current absolute offset with
   * empty fields, WITHOUT advancing this (parent) reader. Used for
   * multi-candidate probing; on success call adopt() to commit the child.
   */
  fork(length?: number): PacketReader {
    const len = length === undefined ? this.remaining : Math.max(0, Math.min(length, this.remaining));
    const end = this._cursor + len;
    const sub = this.buffer.subarray(this._cursor, end);
    return new PacketReader(sub, this.baseOffset + this._cursor);
  }

  /**
   * Bounded sub-reader: advances this reader by
   * min(max(0, length), remaining) bytes and returns the child reader.
   */
  createSubReader(length?: number): PacketReader {
    if (length !== undefined && length > this.remaining) {
      this._truncated = true;
    }
    const len = length === undefined ? this.remaining : Math.min(Math.max(0, length), this.remaining);
    const start = this._cursor;
    const sub = this.buffer.subarray(start, start + len);
    this._cursor = start + len;
    return new PacketReader(sub, this.baseOffset + start);
  }

  /**
   * Commit a forked / probed child reader into this reader (cursor,
   * truncation and collected fields). Used by the registry after a
   * successful multi-candidate probe.
   */
  adopt(child: PacketReader): void {
    this._cursor = Math.max(
      0,
      Math.min(child.baseOffset - this.baseOffset + child._cursor, this.buffer.length),
    );
    if (child._truncated) this._truncated = true;
    for (const field of child._fields) this._fields.push(field);
  }
}
