// frontend/src/features/packet-decoder/parsers/application/dhcp.ts
import type { ParsedLayer, ParsedField } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, bytesToIPv4, bytesToMac, bytesToString, toHex } from '../../engine/utils';

const DHCP_MESSAGE_TYPES: Record<number, string> = {
  1: 'Discover (1)',
  2: 'Offer (2)',
  3: 'Request (3)',
  4: 'Decline (4)',
  5: 'ACK (5)',
  6: 'NAK (6)',
  7: 'Release (7)',
  8: 'Inform (8)',
};

const DHCP_OPTION_NAMES: Record<number, string> = {
  1: 'Subnet Mask',
  3: 'Router',
  4: 'Time Server',
  6: 'Domain Name Server',
  12: 'Host Name',
  15: 'Domain Name',
  28: 'Broadcast Address',
  33: 'Static Route',
  42: 'Network Time Protocol Servers',
  43: 'Vendor Specific Information',
  50: 'Requested IP Address',
  51: 'IP Address Lease Time',
  52: 'Option Overload',
  53: 'DHCP Message Type',
  54: 'DHCP Server Identifier',
  55: 'Parameter Request List',
  56: 'Message',
  57: 'Maximum DHCP Message Size',
  58: 'Renewal Time Value (T1)',
  59: 'Rebinding Time Value (T2)',
  60: 'Vendor Class Identifier',
  61: 'Client Identifier',
  82: 'Relay Agent Information',
  119: 'Domain Search',
  121: 'Classless Static Route',
};

export function parseDHCP(reader: PacketReader): ParsedLayer | null {
  if (reader.remaining < 28) return null;

  const startOffset = reader.absoluteOffset;
  const fields: ParsedField[] = [];

  // Byte 0: Opcode
  const opOff = reader.absoluteOffset;
  const op = reader.readUint8();
  const opName = op === 1 ? 'BootRequest (1)' : op === 2 ? 'BootReply (2)' : `Unknown (${op})`;
  fields.push({
    name: 'Message Type (Opcode)',
    value: op,
    displayValue: opName,
    offset: opOff,
    length: 1,
  });

  // Byte 1: Hardware Type
  const htypeOff = reader.absoluteOffset;
  const htype = reader.readUint8();
  const htypeName = htype === 1 ? 'Ethernet (0x01)' : toHex(htype, 2);
  fields.push({
    name: 'Hardware Type',
    value: htype,
    displayValue: htypeName,
    offset: htypeOff,
    length: 1,
  });

  // Byte 2: Hardware Address Length
  const hlenOff = reader.absoluteOffset;
  const hlen = reader.readUint8();
  fields.push({
    name: 'Hardware Address Length',
    value: hlen,
    displayValue: `${hlen} bytes`,
    offset: hlenOff,
    length: 1,
  });

  // Byte 3: Hops
  const hopsOff = reader.absoluteOffset;
  const hops = reader.readUint8();
  fields.push({
    name: 'Hops',
    value: hops,
    displayValue: `${hops}`,
    offset: hopsOff,
    length: 1,
  });

  // Bytes 4-7: Transaction ID
  const xidOff = reader.absoluteOffset;
  const xid = reader.readUint32();
  fields.push({
    name: 'Transaction ID (xid)',
    value: xid,
    displayValue: toHex(xid, 8),
    offset: xidOff,
    length: 4,
  });

  // Bytes 8-9: Seconds Elapsed
  const secsOff = reader.absoluteOffset;
  const secs = reader.readUint16();
  fields.push({
    name: 'Seconds Elapsed',
    value: secs,
    displayValue: `${secs} s`,
    offset: secsOff,
    length: 2,
  });

  // Bytes 10-11: Flags
  const flagsOff = reader.absoluteOffset;
  const flags = reader.readUint16();
  const isBcast = (flags & 0x8000) !== 0;
  fields.push({
    name: 'Flags',
    value: flags,
    displayValue: `${toHex(flags, 4)} (${isBcast ? 'Broadcast' : 'Unicast'})`,
    offset: flagsOff,
    length: 2,
    children: [
      {
        name: 'Broadcast Flag',
        value: isBcast,
        displayValue: isBcast ? 'Broadcast (1)' : 'Unicast (0)',
        offset: flagsOff,
        length: 2,
        bitOffset: 0,
        bitLength: 1,
      },
    ],
  });

  // Bytes 12-15: Client IP (ciaddr)
  const ciaddrOff = reader.absoluteOffset;
  const ciaddr = reader.readIPv4();
  fields.push({ name: 'Client IP Address (ciaddr)', value: ciaddr, displayValue: ciaddr, offset: ciaddrOff, length: 4 });

  // Bytes 16-19: Your IP (yiaddr)
  const yiaddrOff = reader.absoluteOffset;
  const yiaddr = reader.readIPv4();
  fields.push({ name: 'Your (client) IP Address (yiaddr)', value: yiaddr, displayValue: yiaddr, offset: yiaddrOff, length: 4 });

  // Bytes 20-23: Server IP (siaddr)
  const siaddrOff = reader.absoluteOffset;
  const siaddr = reader.readIPv4();
  fields.push({ name: 'Next Server IP Address (siaddr)', value: siaddr, displayValue: siaddr, offset: siaddrOff, length: 4 });

  // Bytes 24-27: Gateway IP (giaddr)
  const giaddrOff = reader.absoluteOffset;
  const giaddr = reader.readIPv4();
  fields.push({ name: 'Relay Agent IP Address (giaddr)', value: giaddr, displayValue: giaddr, offset: giaddrOff, length: 4 });

  // Bytes 28-43: Client MAC (chaddr: 16 bytes), 截断报文按实际剩余长度读取避免越界
  const chaddrOff = reader.absoluteOffset;
  const chaddrLen = Math.min(16, reader.remaining);
  const chaddrBytes = reader.readBytes(chaddrLen);
  let macDisplay = bytesToHex(chaddrBytes);
  if (hlen === 6 && chaddrBytes.length >= 6) {
    macDisplay = bytesToMac(chaddrBytes.subarray(0, 6));
  }
  fields.push({
    name: 'Client Hardware Address (chaddr)',
    value: macDisplay,
    displayValue: macDisplay,
    offset: chaddrOff,
    length: chaddrBytes.length,
  });

  // Bytes 44-107: sname (64B), Bytes 108-235: file (128B), 之后为 Magic Cookie / vend 区域
  const remainingBeforeOpts = reader.remaining;
  let cookieOffsetInRemaining = -1;
  const peeked = reader.peekBytes(remainingBeforeOpts);
  for (let i = 0; i + 4 <= peeked.length; i++) {
    if (peeked[i] === 0x63 && peeked[i + 1] === 0x82 && peeked[i + 2] === 0x53 && peeked[i + 3] === 0x63) {
      cookieOffsetInRemaining = i;
      break;
    }
  }

  if (cookieOffsetInRemaining >= 0) {
    if (cookieOffsetInRemaining >= 192) {
      const snameOff = reader.absoluteOffset;
      const snameBytes = reader.readBytes(64);
      const snameStr = bytesToString(snameBytes).replace(/\0/g, '').trim();
      fields.push({
        name: 'Server Host Name (sname)',
        value: snameStr,
        displayValue: snameStr || 'Not given',
        offset: snameOff,
        length: 64,
      });

      const fileOff = reader.absoluteOffset;
      const fileBytes = reader.readBytes(128);
      const fileStr = bytesToString(fileBytes).replace(/\0/g, '').trim();
      fields.push({
        name: 'Boot File Name (file)',
        value: fileStr,
        displayValue: fileStr || 'Not given',
        offset: fileOff,
        length: 128,
      });
      const extraPad = cookieOffsetInRemaining - 192;
      if (extraPad > 0) reader.skip(extraPad);
    } else {
      const snameLen = Math.min(64, cookieOffsetInRemaining);
      const snameOff = reader.absoluteOffset;
      const snameBytes = reader.readBytes(snameLen);
      const snameStr = bytesToString(snameBytes).replace(/\0/g, '').trim();
      fields.push({
        name: 'Server Host Name (sname)',
        value: snameStr,
        displayValue: snameStr || 'Not given',
        offset: snameOff,
        length: snameBytes.length,
      });
      const remFile = cookieOffsetInRemaining - snameLen;
      if (remFile > 0) {
        const fileOff = reader.absoluteOffset;
        const fileBytes = reader.readBytes(remFile);
        const fileStr = bytesToString(fileBytes).replace(/\0/g, '').trim();
        fields.push({
          name: 'Boot File Name (file)',
          value: fileStr,
          displayValue: fileStr || 'Not given',
          offset: fileOff,
          length: fileBytes.length,
        });
      }
    }
  } else {
    const snameLen = Math.min(64, reader.remaining);
    if (snameLen > 0) {
      const snameOff = reader.absoluteOffset;
      const snameBytes = reader.readBytes(snameLen);
      const snameStr = bytesToString(snameBytes).replace(/\0/g, '').trim();
      fields.push({
        name: 'Server Host Name (sname)',
        value: snameStr,
        displayValue: snameStr || 'Not given',
        offset: snameOff,
        length: snameBytes.length,
      });
    }
    const fileLen = Math.min(128, reader.remaining);
    if (fileLen > 0) {
      const fileOff = reader.absoluteOffset;
      const fileBytes = reader.readBytes(fileLen);
      const fileStr = bytesToString(fileBytes).replace(/\0/g, '').trim();
      fields.push({
        name: 'Boot File Name (file)',
        value: fileStr,
        displayValue: fileStr || 'Not given',
        offset: fileOff,
        length: fileBytes.length,
      });
    }
  }

  let dhcpMsgType = '';

  // Magic Cookie 检查: 0x63825363 为 DHCP, 否则为纯 BOOTP (RFC 951)
  let isDhcpCookie = false;
  if (reader.remaining >= 4) {
    const cookieOff = reader.absoluteOffset;
    const cookie = reader.readUint32();
    isDhcpCookie = cookie === 0x63825363;

    fields.push({
      name: isDhcpCookie ? 'Magic Cookie (DHCP)' : 'Magic Cookie (BOOTP vend area follows)',
      value: cookie,
      displayValue: isDhcpCookie ? 'DHCP (0x63825363)' : toHex(cookie, 8),
      offset: cookieOff,
      length: 4,
    });

    if (isDhcpCookie) {
      // Parse DHCP Options
      while (reader.remaining > 0) {
        const optOff = reader.absoluteOffset;
        const optCode = reader.readUint8();

        if (optCode === 0) { // Pad
          fields.push({
            name: 'Option: (0) Pad',
            value: 0,
            displayValue: 'Padding',
            offset: optOff,
            length: 1,
          });
          continue;
        }

        if (optCode === 255) { // End
          fields.push({
            name: 'Option: (255) End',
            value: 255,
            displayValue: 'End Option',
            offset: optOff,
            length: 1,
          });
          break;
        }

        if (reader.remaining < 1) break;
        const optLen = reader.readUint8();
        const actualLen = Math.min(optLen, reader.remaining);
        const optValBytes = reader.readBytes(actualLen);
        const optName = DHCP_OPTION_NAMES[optCode] || `Option ${optCode}`;

        let optDisplay = bytesToHex(optValBytes);
        const optChildren: ParsedField[] = [
          { name: 'Option Code', value: optCode, displayValue: `${optCode} (${optName})`, offset: optOff, length: 1 },
          { name: 'Option Length', value: optLen, displayValue: `${optLen} bytes`, offset: optOff + 1, length: 1 },
        ];

        switch (optCode) {
          case 53: { // DHCP Message Type
            if (optValBytes.length === 1) {
              const msgNum = optValBytes[0] ?? 0;
              dhcpMsgType = DHCP_MESSAGE_TYPES[msgNum] || `Unknown (${msgNum})`;
              optDisplay = dhcpMsgType;
              optChildren.push({ name: 'Message Type', value: msgNum, displayValue: dhcpMsgType, offset: optOff + 2, length: 1 });
            }
            break;
          }

          case 1: // Subnet Mask
          case 50: { // Requested IP Address
            if (optValBytes.length === 4) {
              const ip = bytesToIPv4(optValBytes);
              optDisplay = ip;
              optChildren.push({ name: 'IP Address', value: ip, displayValue: ip, offset: optOff + 2, length: 4 });
            }
            break;
          }

          case 3: // Router
          case 4: // Time Server
          case 6: { // Domain Name Server
            const ips: string[] = [];
            for (let i = 0; i + 4 <= optValBytes.length; i += 4) {
              ips.push(bytesToIPv4(optValBytes.subarray(i, i + 4)));
            }
            optDisplay = ips.join(', ');
            ips.forEach((ip, idx) => {
              optChildren.push({ name: `IP Address ${idx + 1}`, value: ip, displayValue: ip, offset: optOff + 2 + idx * 4, length: 4 });
            });
            break;
          }

          case 12: // Host Name
          case 15: // Domain Name
          case 56: // Message
          case 60: { // Vendor Class Identifier
            optDisplay = bytesToString(optValBytes);
            optChildren.push({ name: 'String Value', value: optDisplay, displayValue: optDisplay, offset: optOff + 2, length: actualLen });
            break;
          }

          case 51: // Lease Time
          case 58: // T1 Renewal
          case 59: { // T2 Rebinding
            if (optValBytes.length === 4) {
              const numSecs = (((optValBytes[0] ?? 0) << 24) | ((optValBytes[1] ?? 0) << 16) | ((optValBytes[2] ?? 0) << 8) | (optValBytes[3] ?? 0)) >>> 0;
              optDisplay = `${numSecs} s (${Math.floor(numSecs / 3600)}h)`;
              optChildren.push({ name: 'Seconds', value: numSecs, displayValue: optDisplay, offset: optOff + 2, length: 4 });
            }
            break;
          }

          case 55: { // Parameter Request List
            const requested: string[] = [];
            for (const code of optValBytes) {
              requested.push(`${code} (${DHCP_OPTION_NAMES[code] || 'Unknown'})`);
            }
            optDisplay = requested.join(', ');
            optChildren.push({ name: 'Requested Items', value: optDisplay, displayValue: optDisplay, offset: optOff + 2, length: actualLen });
            break;
          }

          case 33: { // Static Route
            const routes: string[] = [];
            for (let i = 0; i + 8 <= optValBytes.length; i += 8) {
              const dstIp = bytesToIPv4(optValBytes.subarray(i, i + 4));
              const rtrIp = bytesToIPv4(optValBytes.subarray(i + 4, i + 8));
              routes.push(`${dstIp} -> ${rtrIp}`);
              optChildren.push({ name: `Route ${Math.floor(i / 8) + 1}`, value: `${dstIp} -> ${rtrIp}`, displayValue: `Dest: ${dstIp}, Router: ${rtrIp}`, offset: optOff + 2 + i, length: 8 });
            }
            optDisplay = routes.join(', ');
            break;
          }

          case 61: { // Client Identifier
            if (optValBytes.length > 1) {
              const hType = optValBytes[0];
              const idData = optValBytes.subarray(1);
              optDisplay = hType === 1 && idData.length === 6 ? `Ethernet: ${bytesToMac(idData)}` : `Type ${hType}: ${bytesToHex(idData)}`;
              optChildren.push({ name: 'Hardware Type', value: hType, displayValue: `${hType}`, offset: optOff + 2, length: 1 });
              optChildren.push({ name: 'Client ID', value: bytesToHex(idData), displayValue: optDisplay, offset: optOff + 3, length: idData.length });
            }
            break;
          }

          case 82: { // Relay Agent Information
            // 修复 subLen === 0 时的错位 (不再 Math.max(1, subLen)), 越界立即终止
            let subCur = 0;
            const subFields: ParsedField[] = [];
            while (subCur + 2 <= optValBytes.length) {
              const subCode = optValBytes[subCur] ?? 0;
              const subLen = optValBytes[subCur + 1] ?? 0;
              if (subCur + 2 + subLen > optValBytes.length) {
                break; // 无效边界, 停止解析防止错位
              }
              const subData = optValBytes.subarray(subCur + 2, subCur + 2 + subLen);
              const subName = subCode === 1 ? 'Agent Circuit ID' : subCode === 2 ? 'Agent Remote ID' : `Sub-option ${subCode}`;
              subFields.push({
                name: subName,
                value: bytesToString(subData) || bytesToHex(subData),
                displayValue: `${bytesToString(subData)} (${bytesToHex(subData)})`,
                offset: optOff + 2 + subCur,
                length: 2 + subLen,
              });
              subCur += 2 + subLen;
            }
            optChildren.push(...subFields);
            optDisplay = `${subFields.length} sub-options`;
            break;
          }

          case 121: { // Classless Static Route (RFC 3442)
            let cCur = 0;
            const cRoutes: string[] = [];
            while (cCur < optValBytes.length) {
              const maskBits = optValBytes[cCur++] ?? 0;
              if (maskBits > 32) break;
              const sigOctets = Math.ceil(maskBits / 8);
              if (cCur + sigOctets + 4 > optValBytes.length) break;
              const prefixBytes = new Uint8Array(4);
              prefixBytes.set(optValBytes.subarray(cCur, cCur + Math.min(4, sigOctets)));
              cCur += sigOctets;
              const rtrBytes = optValBytes.subarray(cCur, cCur + 4);
              cCur += 4;
              const destNet = `${bytesToIPv4(prefixBytes)}/${maskBits}`;
              const rtrIp = bytesToIPv4(rtrBytes);
              const rStr = `${destNet} via ${rtrIp}`;
              cRoutes.push(rStr);
              optChildren.push({ name: `Route: ${destNet}`, value: rStr, displayValue: `Prefix: ${destNet}, Router: ${rtrIp}`, offset: optOff + 2 + cCur - (1 + sigOctets + 4), length: 1 + sigOctets + 4 });
            }
            optDisplay = cRoutes.join(', ');
            break;
          }

          default:
            optChildren.push({ name: 'Value', value: optDisplay, displayValue: optDisplay, offset: optOff + 2, length: actualLen });
            break;
        }

        fields.push({
          name: `Option: (${optCode}) ${optName}`,
          value: optDisplay,
          displayValue: optDisplay,
          offset: optOff,
          length: 2 + actualLen,
          children: optChildren,
        });
      }
    } else {
      // 纯 BOOTP (RFC 951): Magic Cookie 缺失时解析 64 字节 Vendor-Specific Area (vend)
      const vendLen = Math.min(64, reader.remaining);
      if (vendLen > 0) {
        const vendOff = reader.absoluteOffset;
        const vendBytes = reader.readBytes(vendLen);
        fields.push({
          name: 'Vendor-Specific Area (vend)',
          value: bytesToHex(vendBytes),
          displayValue: `${vendBytes.length} bytes (${bytesToHex(vendBytes)})`,
          offset: vendOff,
          length: vendBytes.length,
        });
      }
    }
  }

  const totalLength = reader.absoluteOffset - startOffset;
  const summaryTitle = isDhcpCookie ? (dhcpMsgType ? `DHCP ${dhcpMsgType}` : 'DHCP') : `BOOTP (${opName})`;

  return {
    id: `dhcp_${startOffset}`,
    protocol: isDhcpCookie ? 'DHCP' : 'BOOTP',
    layerCategory: 'Application',
    summary: `${summaryTitle}, Transaction ID: ${toHex(xid, 8)}, Client MAC: ${macDisplay}`,
    headerLength: totalLength,
    offset: startOffset,
    length: totalLength,
    fields,
    payload: null,
    color: '#0891b2',
    docKey: isDhcpCookie ? 'cd_feature_dhcp_message_format' : 'cd_feature_booptp_message',
  };
}

// 注册协议
registry.register('DHCP', parseDHCP, ['bootp', 'dhcpv4', 'bootstrap protocol']);
registry.registerUdpPort(67, 'DHCP');
registry.registerUdpPort(68, 'DHCP');