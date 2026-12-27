// frontend/src/features/packet-decoder/parsers/application/http.ts
import type { ParsedLayer, ParsedField } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToString, bytesToHex, toHex } from '../../engine/utils';

const HTTP2_FRAME_TYPES: Record<number, string> = {
  0: 'DATA (0x0)',
  1: 'HEADERS (0x1)',
  2: 'PRIORITY (0x2)',
  3: 'RST_STREAM (0x3)',
  4: 'SETTINGS (0x4)',
  5: 'PUSH_PROMISE (0x5)',
  6: 'PING (0x6)',
  7: 'GOAWAY (0x7)',
  8: 'WINDOW_UPDATE (0x8)',
  9: 'CONTINUATION (0x9)',
};

const HTTP2_ERROR_CODES: Record<number, string> = {
  0: 'NO_ERROR (0)',
  1: 'PROTOCOL_ERROR (1)',
  2: 'INTERNAL_ERROR (2)',
  3: 'FLOW_CONTROL_ERROR (3)',
  7: 'CANCEL (7)',
  8: 'COMPRESSION_ERROR (8)',
  10: 'REFUSED_STREAM (10)',
  11: 'ENHANCE_YOUR_CALM (11)',
};

const HTTP2_SETTINGS_IDS: Record<number, string> = {
  1: 'HEADER_TABLE_SIZE (1)',
  2: 'ENABLE_PUSH (2)',
  3: 'MAX_CONCURRENT_STREAMS (3)',
  4: 'INITIAL_WINDOW_SIZE (4)',
  5: 'MAX_FRAME_SIZE (5)',
  6: 'MAX_HEADER_LIST_SIZE (6)',
};

const HTTP2_PREFACE = 'PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n';

function startsWithHttp2Preface(bytes: Uint8Array): boolean {
  if (bytes.length < HTTP2_PREFACE.length) return false;
  for (let i = 0; i < HTTP2_PREFACE.length; i++) {
    if (bytes[i] !== HTTP2_PREFACE.charCodeAt(i)) return false;
  }
  return true;
}

function readU32(bytes: Uint8Array, pos: number): number {
  return (((bytes[pos] ?? 0) << 24) | ((bytes[pos + 1] ?? 0) << 16) | ((bytes[pos + 2] ?? 0) << 8) | (bytes[pos + 3] ?? 0)) >>> 0;
}

/** 按字节扫描报文头结束符: 支持 CRLFCRLF / CRLF+LF / LFLF / LF+CRLF */
function findHeaderEnd(bytes: Uint8Array): { index: number; delimLen: number } {
  for (let i = 0; i + 1 < bytes.length; i++) {
    if (bytes[i] === 0x0d && bytes[i + 1] === 0x0a) {
      if (i + 3 < bytes.length && bytes[i + 2] === 0x0d && bytes[i + 3] === 0x0a) return { index: i, delimLen: 4 };
      if (i + 2 < bytes.length && bytes[i + 2] === 0x0a) return { index: i, delimLen: 3 };
    } else if (bytes[i] === 0x0a) {
      if (bytes[i + 1] === 0x0a) return { index: i, delimLen: 2 };
      if (i + 2 < bytes.length && bytes[i + 1] === 0x0d && bytes[i + 2] === 0x0a) return { index: i, delimLen: 3 };
    }
  }
  return { index: -1, delimLen: 0 };
}

/** 按字节切分行 (CRLF 与 LF 均可), 返回每行的字节区间 */
function splitByteLines(bytes: Uint8Array): { start: number; end: number }[] {
  const lines: { start: number; end: number }[] = [];
  let cur = 0;
  while (cur < bytes.length) {
    let nl = -1;
    let nlLen = 0;
    for (let i = cur; i < bytes.length; i++) {
      if (bytes[i] === 0x0d && i + 1 < bytes.length && bytes[i + 1] === 0x0a) { nl = i; nlLen = 2; break; }
      if (bytes[i] === 0x0a) { nl = i; nlLen = 1; break; }
    }
    if (nl === -1) {
      lines.push({ start: cur, end: bytes.length });
      break;
    }
    lines.push({ start: cur, end: nl });
    cur = nl + nlLen;
  }
  return lines;
}

/** 解码 HTTP/2 帧体 (SETTINGS / PING / GOAWAY / WINDOW_UPDATE / RST_STREAM) */
function decodeHttp2FrameBody(fType: number, body: Uint8Array, bodyOffset: number): ParsedField[] {
  const children: ParsedField[] = [];
  switch (fType) {
    case 3: { // RST_STREAM
      if (body.length >= 4) {
        const errCode = readU32(body, 0);
        children.push({ name: 'Error Code', value: errCode, displayValue: `${HTTP2_ERROR_CODES[errCode] || toHex(errCode, 8)} (${errCode})`, offset: bodyOffset, length: 4 });
      }
      break;
    }
    case 4: { // SETTINGS
      for (let i = 0; i + 6 <= body.length; i += 6) {
        const id = ((body[i] ?? 0) << 8) | (body[i + 1] ?? 0);
        const val = readU32(body, i + 2);
        children.push({
          name: `Setting: ${HTTP2_SETTINGS_IDS[id] || toHex(id, 4)}`,
          value: val,
          displayValue: `${HTTP2_SETTINGS_IDS[id] || toHex(id, 4)} = ${val}`,
          offset: bodyOffset + i,
          length: 6,
        });
      }
      break;
    }
    case 6: { // PING
      if (body.length >= 8) {
        children.push({ name: 'Opaque Data', value: bytesToHex(body), displayValue: bytesToHex(body), offset: bodyOffset, length: body.length });
      }
      break;
    }
    case 7: { // GOAWAY
      if (body.length >= 8) {
        const lastStream = readU32(body, 0) & 0x7fffffff;
        const errCode = readU32(body, 4);
        children.push(
          { name: 'Last Stream ID', value: lastStream, displayValue: `${lastStream}`, offset: bodyOffset, length: 4 },
          { name: 'Error Code', value: errCode, displayValue: `${HTTP2_ERROR_CODES[errCode] || toHex(errCode, 8)} (${errCode})`, offset: bodyOffset + 4, length: 4 }
        );
      }
      break;
    }
    case 8: { // WINDOW_UPDATE
      if (body.length >= 4) {
        const increment = readU32(body, 0) & 0x7fffffff;
        children.push({ name: 'Window Size Increment', value: increment, displayValue: `${increment}`, offset: bodyOffset, length: 4 });
      }
      break;
    }
    default:
      break;
  }
  return children;
}

export function parseHTTP(reader: PacketReader): ParsedLayer | null {
  if (reader.remaining < 4) return null;

  const startOffset = reader.absoluteOffset;
  const rawBytes = reader.readRemaining();

  // Check HTTP/2 Client Connection Preface (按字节比较, 不依赖 UTF-16 偏移)
  if (startsWithHttp2Preface(rawBytes)) {
    const fields: ParsedField[] = [
      {
        name: 'Client Connection Preface',
        value: 'PRI * HTTP/2.0\\r\\n\\r\\nSM\\r\\n\\r\\n',
        displayValue: 'HTTP/2 Client Connection Preface',
        offset: startOffset,
        length: HTTP2_PREFACE.length,
      },
    ];

    // Parse subsequent HTTP/2 frames
    if (rawBytes.length > HTTP2_PREFACE.length) {
      let cur = HTTP2_PREFACE.length;
      const frameChildren: ParsedField[] = [];

      while (cur + 9 <= rawBytes.length) {
        const fStart = startOffset + cur;
        const fLen = ((rawBytes[cur] ?? 0) << 16) | ((rawBytes[cur + 1] ?? 0) << 8) | (rawBytes[cur + 2] ?? 0);
        const fType = rawBytes[cur + 3] ?? 0;
        const fFlags = rawBytes[cur + 4] ?? 0;
        const streamId = (((rawBytes[cur + 5] ?? 0) & 0x7f) << 24) | ((rawBytes[cur + 6] ?? 0) << 16) | ((rawBytes[cur + 7] ?? 0) << 8) | (rawBytes[cur + 8] ?? 0);

        const typeName = HTTP2_FRAME_TYPES[fType] || `Frame Type ${fType}`;
        const bodyAvail = Math.min(fLen, rawBytes.length - (cur + 9));
        const totalFrameLen = 9 + bodyAvail;
        const bodyBytes = rawBytes.subarray(cur + 9, cur + 9 + bodyAvail);
        const bodyChildren = decodeHttp2FrameBody(fType, bodyBytes, fStart + 9);

        frameChildren.push({
          name: `HTTP/2 Frame: ${typeName}`,
          value: `Stream ${streamId}`,
          displayValue: `${typeName}, Stream: ${streamId}, Length: ${fLen} bytes${fLen > bodyAvail ? ' (truncated)' : ''}`,
          offset: fStart,
          length: totalFrameLen,
          children: [
            { name: 'Length', value: fLen, displayValue: `${fLen} bytes`, offset: fStart, length: 3 },
            { name: 'Type', value: fType, displayValue: typeName, offset: fStart + 3, length: 1 },
            { name: 'Flags', value: fFlags, displayValue: toHex(fFlags, 2), offset: fStart + 4, length: 1 },
            { name: 'Stream ID', value: streamId, displayValue: `${streamId}`, offset: fStart + 5, length: 4 },
            ...bodyChildren,
          ],
        });

        cur += 9 + fLen;
      }

      if (frameChildren.length > 0) {
        fields.push({
          name: 'HTTP/2 Frames',
          value: `${frameChildren.length} frames`,
          displayValue: `${frameChildren.length} HTTP/2 frames`,
          offset: startOffset + HTTP2_PREFACE.length,
          length: rawBytes.length - HTTP2_PREFACE.length,
          children: frameChildren,
        });
      }
    }

    return {
      id: `http2_${startOffset}`,
      protocol: 'HTTP/2',
      layerCategory: 'Application',
      summary: 'Hypertext Transfer Protocol Version 2 (HTTP/2)',
      headerLength: rawBytes.length,
      offset: startOffset,
      length: rawBytes.length,
      fields,
      payload: null,
      color: '#0284c7',
      docKey: 'cd_feature_application-layer',
    };
  }

  // -------------------------------------------------------------
  // HTTP/1.x Parsing (纯字节偏移, 支持 CRLF 与 LF 行结尾)
  // -------------------------------------------------------------
  const headerEndInfo = findHeaderEnd(rawBytes);
  const headerEnd = headerEndInfo.index;
  const delimiterLen = headerEndInfo.delimLen;

  const headerBytes = headerEnd !== -1 ? rawBytes.subarray(0, headerEnd) : rawBytes;
  const lineRanges = splitByteLines(headerBytes);
  if (lineRanges.length === 0) return null;

  const firstLineRange = lineRanges[0];
  if (!firstLineRange) return null;

  const firstLineBytes = headerBytes.subarray(firstLineRange.start, firstLineRange.end);
  const firstLine = bytesToString(firstLineBytes).trim();
  if (!firstLine) return null;

  const isRequest = /^(GET|POST|PUT|DELETE|HEAD|OPTIONS|PATCH|TRACE|CONNECT)\s+/i.test(firstLine);
  const isResponse = /^HTTP\/[0-9.]+\s+\d{3}/i.test(firstLine);

  if (!isRequest && !isResponse) return null;

  const fields: ParsedField[] = [];
  const summaryTitle = firstLine;
  const firstLineStart = startOffset + firstLineRange.start;

  // 按字节空格切分请求/状态行, 得到真实 UTF-8 字节偏移
  const spaceIdx1 = firstLineBytes.indexOf(0x20);
  if (isRequest) {
    const methodEnd = spaceIdx1 !== -1 ? spaceIdx1 : firstLineBytes.length;
    const method = bytesToString(firstLineBytes.subarray(0, methodEnd)) || 'GET';
    const restStart = spaceIdx1 !== -1 ? spaceIdx1 + 1 : firstLineBytes.length;
    const restBytes = firstLineBytes.subarray(restStart);
    const spaceIdx2 = restBytes.indexOf(0x20);
    const uriEnd = spaceIdx2 !== -1 ? spaceIdx2 : restBytes.length;
    const uri = bytesToString(restBytes.subarray(0, uriEnd)) || '/';
    const version = spaceIdx2 !== -1 ? bytesToString(restBytes.subarray(uriEnd + 1)) : 'HTTP/1.1';

    const reqChildren: ParsedField[] = [
      { name: 'Method', value: method, displayValue: method, offset: firstLineStart, length: methodEnd },
      { name: 'Request URI', value: uri, displayValue: uri, offset: firstLineStart + restStart, length: uriEnd },
    ];
    if (spaceIdx2 !== -1) {
      const verStart = Math.min(firstLineStart + firstLineBytes.length, firstLineStart + restStart + uriEnd + 1);
      reqChildren.push({
        name: 'HTTP Version',
        value: version,
        displayValue: version,
        offset: verStart,
        length: Math.max(0, firstLineStart + firstLineBytes.length - verStart),
      });
    }

    fields.push({
      name: 'Request Line',
      value: firstLine,
      displayValue: firstLine,
      offset: firstLineStart,
      length: firstLineBytes.length,
      children: reqChildren,
    });
  } else {
    const versionEnd = spaceIdx1 !== -1 ? spaceIdx1 : firstLineBytes.length;
    const version = bytesToString(firstLineBytes.subarray(0, versionEnd)) || 'HTTP/1.1';
    const restStart = spaceIdx1 !== -1 ? spaceIdx1 + 1 : firstLineBytes.length;
    const restBytes = firstLineBytes.subarray(restStart);
    const spaceIdx2 = restBytes.indexOf(0x20);
    const codeEnd = spaceIdx2 !== -1 ? spaceIdx2 : restBytes.length;
    const statusCode = parseInt(bytesToString(restBytes.subarray(0, codeEnd)) || '200', 10);
    const reason = spaceIdx2 !== -1 ? bytesToString(restBytes.subarray(codeEnd + 1)) : 'OK';

    const statusChildren: ParsedField[] = [
      { name: 'HTTP Version', value: version, displayValue: version, offset: firstLineStart, length: versionEnd },
      { name: 'Status Code', value: statusCode, displayValue: `${statusCode}`, offset: firstLineStart + restStart, length: codeEnd, isError: statusCode >= 400 },
    ];
    if (spaceIdx2 !== -1) {
      const reasonStart = Math.min(firstLineStart + firstLineBytes.length, firstLineStart + restStart + codeEnd + 1);
      statusChildren.push({
        name: 'Reason Phrase',
        value: reason,
        displayValue: reason,
        offset: reasonStart,
        length: Math.max(0, firstLineStart + firstLineBytes.length - reasonStart),
      });
    }

    fields.push({
      name: 'Status Line',
      value: firstLine,
      displayValue: firstLine,
      offset: firstLineStart,
      length: firstLineBytes.length,
      children: statusChildren,
    });
  }

  // Parse HTTP Headers (真实字节偏移)
  const headerFields: ParsedField[] = [];
  for (let i = 1; i < lineRanges.length; i++) {
    const range = lineRanges[i];
    if (!range) continue;
    const lineStart = range.start;
    const lineEnd = range.end;
    const lineBytes = headerBytes.subarray(lineStart, lineEnd);
    if (lineBytes.length === 0) continue;
    const colonIdx = lineBytes.indexOf(0x3a);
    if (colonIdx !== -1) {
      const hName = bytesToString(lineBytes.subarray(0, colonIdx)).trim();
      const hVal = bytesToString(lineBytes.subarray(colonIdx + 1)).trim();
      headerFields.push({
        name: hName,
        value: hVal,
        displayValue: `${hName}: ${hVal}`,
        offset: startOffset + lineStart,
        length: lineEnd - lineStart,
      });
    }
  }

  const secondLineRange = lineRanges[1];
  if (headerFields.length > 0 && secondLineRange) {
    fields.push({
      name: 'Headers',
      value: `${headerFields.length} headers`,
      displayValue: `${headerFields.length} headers`,
      offset: startOffset + secondLineRange.start,
      length: headerBytes.length - secondLineRange.start,
      children: headerFields,
    });
  }

  // Body handling
  if (headerEnd !== -1 && headerEnd + delimiterLen < rawBytes.length) {
    const bodyStart = startOffset + headerEnd + delimiterLen;
    const bodyBytes = rawBytes.subarray(headerEnd + delimiterLen);
    const bodyStr = bytesToString(bodyBytes);

    fields.push({
      name: 'Message Body',
      value: bytesToHex(bodyBytes.subarray(0, Math.min(16, bodyBytes.length))),
      displayValue: `${bodyBytes.length} bytes: ${bodyStr.length > 80 ? bodyStr.slice(0, 80) + '...' : bodyStr}`,
      offset: bodyStart,
      length: bodyBytes.length,
    });
  }

  const totalLength = rawBytes.length;

  return {
    id: `http_${startOffset}`,
    protocol: 'HTTP',
    layerCategory: 'Application',
    summary: `Hypertext Transfer Protocol (${summaryTitle})`,
    headerLength: totalLength,
    offset: startOffset,
    length: totalLength,
    fields,
    payload: null,
    color: '#0284c7',
    docKey: 'cd_feature_application-layer',
  };
}

// 注册协议
registry.register('HTTP', parseHTTP, ['http1', 'http/1.1', 'http/1.0', 'hypertext transfer protocol']);
registry.registerTcpPort(80, 'HTTP');
registry.registerTcpPort(8080, 'HTTP');
registry.registerTcpPort(8000, 'HTTP');
registry.registerTcpPort(3128, 'HTTP');
registry.registerTcpPort(8888, 'HTTP');