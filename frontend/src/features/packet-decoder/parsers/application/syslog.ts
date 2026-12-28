// frontend/src/features/packet-decoder/parsers/application/syslog.ts
import type { ParsedLayer, ParsedField } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToString } from '../../engine/utils';

const SYSLOG_FACILITIES: Record<number, string> = {
  0: 'kernel messages (0)',
  1: 'user-level messages (1)',
  2: 'mail system (2)',
  3: 'system daemons (3)',
  4: 'security/authorization messages (4)',
  5: 'messages generated internally by syslogd (5)',
  6: 'line printer subsystem (6)',
  7: 'network news subsystem (7)',
  8: 'UUCP subsystem (8)',
  9: 'clock daemon (9)',
  10: 'security/authorization messages (10)',
  11: 'FTP daemon (11)',
  12: 'NTP subsystem (12)',
  13: 'log audit (13)',
  14: 'log alert (14)',
  15: 'clock daemon (15)',
  16: 'local use 0 (16)',
  17: 'local use 1 (17)',
  18: 'local use 2 (18)',
  19: 'local use 3 (19)',
  20: 'local use 4 (20)',
  21: 'local use 5 (21)',
  22: 'local use 6 (22)',
  23: 'local use 7 (23)',
};

const SYSLOG_SEVERITIES: Record<number, string> = {
  0: 'Emergency: system is unusable (0)',
  1: 'Alert: action must be taken immediately (1)',
  2: 'Critical: critical conditions (2)',
  3: 'Error: error conditions (3)',
  4: 'Warning: warning conditions (4)',
  5: 'Notice: normal but significant condition (5)',
  6: 'Informational: informational messages (6)',
  7: 'Debug: debug-level messages (7)',
};

function isDigit(b: number | undefined): boolean {
  return b !== undefined && b >= 0x30 && b <= 0x39;
}

/** 读取一个以空格分隔的 token, 返回字节区间与下一个起点 */
function nextToken(bytes: Uint8Array, from: number): { start: number; end: number; next: number } | null {
  if (from >= bytes.length) return null;
  const start = from;
  let end = from;
  while (end < bytes.length && bytes[end] !== 0x20) end++;
  return { start, end, next: Math.min(end + 1, bytes.length) };
}

/** 解析一个 RFC 5424 Structured Data 元素 [id k="v" ...] */
function parseSdElement(bytes: Uint8Array, pos: number, baseOffset: number): { field: ParsedField; next: number } | null {
  if (pos >= bytes.length || bytes[pos] !== 0x5b) return null; // '['
  const elemStart = pos;
  let i = pos + 1;
  const children: ParsedField[] = [];
  // SD-ID
  let idEnd = i;
  while (idEnd < bytes.length && bytes[idEnd] !== 0x20 && bytes[idEnd] !== 0x5d) idEnd++; // space or ']'
  const id = bytesToString(bytes.subarray(i, idEnd));
  children.push({ name: 'SD-ID', value: id, displayValue: id, offset: baseOffset + i, length: idEnd - i });
  i = idEnd;
  // 参数 k="v" 重复段
  while (i < bytes.length && bytes[i] !== 0x5d) {
    if (bytes[i] === 0x20) { i++; continue; }
    const paramStart = i;
    let nameEnd = i;
    while (nameEnd < bytes.length && bytes[nameEnd] !== 0x3d) nameEnd++; // '='
    if (nameEnd >= bytes.length || bytes[nameEnd] !== 0x3d) break;
    const name = bytesToString(bytes.subarray(i, nameEnd));
    i = nameEnd + 1;
    if (i >= bytes.length || bytes[i] !== 0x22) break; // '"'
    i++;
    const valParts: number[] = [];
    while (i < bytes.length && bytes[i] !== 0x22) {
      if (bytes[i] === 0x5c && i + 1 < bytes.length) { valParts.push(bytes[i + 1] ?? 0); i += 2; }
      else { valParts.push(bytes[i] ?? 0); i++; }
    }
    if (i >= bytes.length) break;
    i++; // 结束引号
    const value = bytesToString(new Uint8Array(valParts));
    children.push({
      name: `Param: ${name}`,
      value,
      displayValue: `${name}="${value}"`,
      offset: baseOffset + paramStart,
      length: i - paramStart,
    });
  }
  if (i >= bytes.length || bytes[i] !== 0x5d) return null;
  i++; // ']'
  const field: ParsedField = {
    name: `SD Element: ${id}`,
    value: id,
    displayValue: `[${id}] (${children.length - 1} param(s))`,
    offset: baseOffset + elemStart,
    length: i - elemStart,
    children,
  };
  return { field, next: i };
}

/** 解析全部 Structured Data 元素 (不止第 1 个!) */
function parseStructuredData(bytes: Uint8Array, from: number, baseOffset: number): { fields: ParsedField[]; next: number } {
  const fields: ParsedField[] = [];
  let pos = from;
  while (pos < bytes.length && bytes[pos] === 0x5b) {
    const elem = parseSdElement(bytes, pos, baseOffset);
    if (!elem) break;
    fields.push(elem.field);
    pos = elem.next;
  }
  return { fields, next: pos };
}

export function parseSyslog(reader: PacketReader): ParsedLayer | null {
  if (reader.remaining < 3) return null;

  const startOffset = reader.absoluteOffset;
  const rawBytes = reader.readRemaining();

  // 按字节扫描 <PRI> (ASCII, 真实 UTF-8 字节偏移)
  let gtIdx = -1;
  if (rawBytes[0] === 0x3c) { // '<'
    for (let i = 1; i <= 4 && i < rawBytes.length; i++) {
      if (rawBytes[i] === 0x3e) { gtIdx = i; break; } // '>'
      if (!isDigit(rawBytes[i])) break;
    }
  }

  if (gtIdx === -1) {
    // 无 <PRI> 前缀: 按原始消息体输出
    const text = bytesToString(rawBytes);
    return {
      id: `syslog_${startOffset}`,
      protocol: 'Syslog',
      layerCategory: 'Application',
      summary: `Syslog Message: ${text.slice(0, 60)}`,
      headerLength: rawBytes.length,
      offset: startOffset,
      length: rawBytes.length,
      fields: [
        {
          name: 'Message',
          value: text,
          displayValue: text,
          offset: startOffset,
          length: rawBytes.length,
        },
      ],
      payload: null,
      color: '#64748b',
      docKey: 'cd_feature_application-layer',
    };
  }

  const priVal = parseInt(bytesToString(rawBytes.subarray(1, gtIdx)), 10);
  const facility = priVal >> 3;
  const severity = priVal & 0x07;

  const facName = SYSLOG_FACILITIES[facility] || `Facility ${facility}`;
  const sevName = SYSLOG_SEVERITIES[severity] || `Severity ${severity}`;

  const priLength = gtIdx + 1; // <PRI> 字节长度
  const restStart = gtIdx + 1;

  // PRI 字段: 真实字节偏移, 不再使用伪造的 bitOffset/bitLength
  const fields: ParsedField[] = [
    {
      name: 'Priority (PRI)',
      value: priVal,
      displayValue: `<${priVal}> (Facility: ${facility}, Severity: ${severity})`,
      offset: startOffset,
      length: priLength,
      children: [
        {
          name: 'Facility',
          value: facility,
          displayValue: facName,
          offset: startOffset,
          length: priLength,
        },
        {
          name: 'Severity',
          value: severity,
          displayValue: sevName,
          offset: startOffset,
          length: priLength,
          isError: severity <= 3,
        },
      ],
    },
  ];

  // RFC 5424 判定: <PRI> 后紧跟单个非零数字 + 空格 (版本)
  const isRfc5424 =
    isDigit(rawBytes[restStart]) &&
    rawBytes[restStart] !== 0x30 &&
    restStart + 1 < rawBytes.length &&
    rawBytes[restStart + 1] === 0x20;

  if (isRfc5424) {
    // RFC 5424: VERSION TIMESTAMP HOSTNAME APP-NAME PROCID MSGID [SD] MSG
    const token = (from: number) => nextToken(rawBytes, from);
    const verTok = token(restStart);
    const tsTok = verTok ? token(verTok.next) : null;
    const hostTok = tsTok ? token(tsTok.next) : null;
    const appTok = hostTok ? token(hostTok.next) : null;
    const procTok = appTok ? token(appTok.next) : null;
    const msgIdTok = procTok ? token(procTok.next) : null;

    const pushTokenField = (name: string, tok: { start: number; end: number } | null, display?: string) => {
      if (!tok) return;
      const text = bytesToString(rawBytes.subarray(tok.start, tok.end));
      fields.push({
        name,
        value: text,
        displayValue: display || text,
        offset: startOffset + tok.start,
        length: tok.end - tok.start,
      });
    };

    pushTokenField('Version', verTok, verTok ? `RFC 5424 Version ${bytesToString(rawBytes.subarray(verTok.start, verTok.end))}` : undefined);
    pushTokenField('Timestamp', tsTok);
    pushTokenField('Hostname', hostTok);
    pushTokenField('App-Name', appTok);
    pushTokenField('ProcID', procTok);
    pushTokenField('MsgID', msgIdTok);

    if (msgIdTok) {
      let sdCursor = msgIdTok.next;
      // Structured Data: '-' 或 [id k="v"]... (解析全部元素)
      if (sdCursor < rawBytes.length && rawBytes[sdCursor] === 0x2d && (sdCursor + 1 >= rawBytes.length || rawBytes[sdCursor + 1] === 0x20)) {
        fields.push({
          name: 'Structured Data',
          value: '-',
          displayValue: '- (none)',
          offset: startOffset + sdCursor,
          length: 1,
        });
        sdCursor = Math.min(sdCursor + 2, rawBytes.length);
      } else {
        const sd = parseStructuredData(rawBytes, sdCursor, startOffset);
        if (sd.fields.length > 0) {
          fields.push(...sd.fields);
        }
        sdCursor = sd.next;
        // Structured Data 后的单个空格分隔符
        if (sdCursor < rawBytes.length && rawBytes[sdCursor] === 0x20) sdCursor++;
      }
      // MSG
      if (sdCursor < rawBytes.length) {
        const msgText = bytesToString(rawBytes.subarray(sdCursor));
        fields.push({
          name: 'Message',
          value: msgText,
          displayValue: msgText,
          offset: startOffset + sdCursor,
          length: rawBytes.length - sdCursor,
        });
      }
    }
  } else {
    // RFC 3164 (BSD): TIMESTAMP HOSTNAME TAG[pid]: MSG
    // The BSD timestamp is a fixed 15-byte "Mmm dd hh:mm:ss" field that
    // contains spaces (e.g. "Oct 11 22:14:15" or "Oct  5 22:14:15").
    // Extract it before splitting so those spaces never shift Hostname/Tag.
    let cursor = restStart;
    const bsdTsEnd = Math.min(rawBytes.length, restStart + 15);
    const bsdTsText = bytesToString(rawBytes.subarray(restStart, bsdTsEnd));
    const bsdTsRe = /^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [ 0-9][0-9] [0-9]{2}:[0-9]{2}:[0-9]{2}$/;
    if (bsdTsEnd - restStart === 15 && bsdTsRe.test(bsdTsText)) {
      fields.push({
        name: 'Timestamp',
        value: bsdTsText,
        displayValue: bsdTsText,
        offset: startOffset + restStart,
        length: 15,
      });
      cursor = restStart + 15;
      while (cursor < rawBytes.length && rawBytes[cursor] === 0x20) cursor++;
    } else {
      const tsTok = nextToken(rawBytes, restStart);
      if (tsTok) {
        const tsText = bytesToString(rawBytes.subarray(tsTok.start, tsTok.end));
        fields.push({
          name: 'Timestamp',
          value: tsText,
          displayValue: tsText,
          offset: startOffset + tsTok.start,
          length: tsTok.end - tsTok.start,
        });
        cursor = tsTok.next;
      }
    }
    const hostTok = nextToken(rawBytes, cursor);
    if (hostTok) {
      const hostText = bytesToString(rawBytes.subarray(hostTok.start, hostTok.end));
      fields.push({
        name: 'Hostname',
        value: hostText,
        displayValue: hostText,
        offset: startOffset + hostTok.start,
        length: hostTok.end - hostTok.start,
      });
      cursor = hostTok.next;
    }
    // Tag: 连续可打印字符, 后跟 ':' 或 '['pid']:'
    const tagStart = cursor;
    let tagEnd = cursor;
    while (tagEnd < rawBytes.length && rawBytes[tagEnd] !== 0x3a && rawBytes[tagEnd] !== 0x20) tagEnd++; // ':' or space
    const tagText = bytesToString(rawBytes.subarray(tagStart, tagEnd));
    if (tagEnd < rawBytes.length && rawBytes[tagEnd] === 0x3a) {
      fields.push({
        name: 'Tag',
        value: tagText,
        displayValue: `${tagText}:`,
        offset: startOffset + tagStart,
        length: tagEnd - tagStart + 1,
      });
      cursor = tagEnd + 1;
    } else {
      cursor = tagStart;
    }
    // 消息主体
    if (cursor < rawBytes.length) {
      const msgText = bytesToString(rawBytes.subarray(cursor)).trim();
      fields.push({
        name: 'Message',
        value: msgText,
        displayValue: msgText,
        offset: startOffset + cursor,
        length: rawBytes.length - cursor,
      });
    }
  }

  const totalLength = rawBytes.length;
  const restText = bytesToString(rawBytes.subarray(restStart)).trim();

  return {
    id: `syslog_${startOffset}`,
    protocol: 'Syslog',
    layerCategory: 'Application',
    summary: `Syslog [${sevName.split(':')[0]}], ${facName.split(' ')[0]}: ${restText.slice(0, 60)}`,
    headerLength: totalLength,
    offset: startOffset,
    length: totalLength,
    fields,
    payload: null,
    color: '#64748b',
    docKey: 'cd_feature_application-layer',
  };
}

// 注册协议
registry.register('Syslog', parseSyslog, ['system-logger', 'syslog-rfc5424', 'syslog-rfc3164']);
registry.registerUdpPort(514, 'Syslog');
registry.registerTcpPort(514, 'Syslog');
registry.registerTcpPort(6514, 'Syslog'); // Syslog over TLS
