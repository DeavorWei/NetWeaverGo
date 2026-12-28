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
  9: 'FORCERENEW (9)',
  10: 'LEASEQUERY (10)',
  11: 'LEASEUNASSIGNED (11)',
  12: 'LEASEUNKNOWN (12)',
  13: 'LEASEACTIVE (13)',
};

const DHCP_SUBOPTION_NAMES: Record<number, string> = {
  1: 'Agent Circuit ID',
  2: 'Agent Remote ID',
  3: 'Reserved (Sub-option 3)',
  4: 'DOCSIS Device Class',
  5: 'Link Selection',
  6: 'Subscriber-ID',
  7: 'RADIUS Attributes',
  8: 'Authentication',
  9: 'Vendor-Specific Information',
  10: 'Relay Agent Flags',
  11: 'Server Identifier Override',
};

const DHCP_OPTION_NAMES: Record<number, string> = {
  0: 'Pad',
  1: 'Subnet Mask',
  2: 'Time Offset',
  3: 'Router',
  4: 'Time Server',
  5: 'Name Server',
  6: 'Domain Name Server',
  7: 'Log Server',
  8: 'Cookie Server',
  9: 'LPR Server',
  10: 'Impress Server',
  11: 'Resource Location Server',
  12: 'Host Name',
  13: 'Boot File Size',
  14: 'Merit Dump File',
  15: 'Domain Name',
  16: 'Swap Server',
  17: 'Root Path',
  18: 'Extensions Path',
  19: 'IP Forwarding Enable/Disable',
  20: 'Non-Local Source Routing Enable/Disable',
  21: 'Policy Filter',
  22: 'Maximum Datagram Reassembly Size',
  23: 'Default IP Time-to-live',
  24: 'Path MTU Aging Timeout',
  25: 'Path MTU Plateau Table',
  26: 'Interface MTU',
  27: 'All Subnets are Local',
  28: 'Broadcast Address',
  29: 'Perform Mask Discovery',
  30: 'Mask Supplier',
  31: 'Perform Router Discovery',
  32: 'Router Solicitation Address',
  33: 'Static Route',
  34: 'Trailer Encapsulation',
  35: 'ARP Cache Timeout',
  36: 'Ethernet Encapsulation',
  37: 'TCP Default TTL',
  38: 'TCP Keepalive Interval',
  39: 'TCP Keepalive Garbage',
  40: 'Network Information Service Domain',
  41: 'Network Information Servers',
  42: 'Network Time Protocol Servers',
  43: 'Vendor Specific Information',
  44: 'NetBIOS over TCP/IP Name Server',
  45: 'NetBIOS over TCP/IP Datagram Distribution Server',
  46: 'NetBIOS over TCP/IP Node Type',
  47: 'NetBIOS over TCP/IP Scope',
  48: 'X Window System Font Server',
  49: 'X Window System Display Manager',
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
  62: 'NetWare/IP Domain',
  63: 'NetWare/IP Option',
  64: 'Network Information Service+ Domain',
  65: 'Network Information Service+ Servers',
  66: 'TFTP Server Name',
  67: 'Bootfile Name',
  68: 'Mobile IP Home Agent',
  69: 'Simple Mail Transport Protocol (SMTP) Server',
  70: 'Post Office Protocol (POP3) Server',
  71: 'Network News Transport Protocol (NNTP) Server',
  72: 'Default World Wide Web (WWW) Server',
  73: 'Default Finger Server',
  74: 'Default Internet Relay Chat (IRC) Server',
  75: 'StreetTalk Server',
  76: 'StreetTalk Directory Assistance (STDA) Server',
  77: 'User-Class',
  78: 'Directory Agent',
  79: 'Service Scope',
  80: 'Rapid Commit',
  81: 'Client FQDN',
  82: 'Relay Agent Information',
  83: 'iSNS',
  84: 'REMOVED/Unassigned',
  85: 'NDS Servers',
  86: 'NDS Tree Name',
  87: 'NDS Context',
  88: 'BCMCS Controller Domain Name List',
  89: 'BCMCS Controller IPv4 Address',
  90: 'Authentication',
  91: 'Client Last Transaction Time',
  92: 'Associated IP',
  93: 'Client System',
  94: 'Client NDI',
  95: 'LDAP',
  96: 'IPv6 Transition',
  97: 'UUID/GUID',
  98: 'User-Auth',
  99: 'GEOCONF_CIVIC',
  100: 'PCode',
  101: 'TCode',
  112: 'Netinfo Address',
  113: 'Netinfo Tag',
  114: 'URL',
  116: 'Auto-Config',
  117: 'Name Service Search',
  118: 'Subnet Selection',
  119: 'Domain Search',
  120: 'SIP Servers DHCP Option',
  121: 'Classless Static Route',
  122: 'CCC',
  123: 'GeoConf Option',
  124: 'V-I Vendor Class',
  125: 'V-I Vendor-Specific Information',
  128: 'PXE - undefined (vendor specific)',
  129: 'PXE - undefined (vendor specific)',
  130: 'PXE - undefined (vendor specific)',
  131: 'PXE - undefined (vendor specific)',
  132: 'PXE - undefined (vendor specific)',
  133: 'PXE - undefined (vendor specific)',
  134: 'PXE - undefined (vendor specific)',
  135: 'PXE - undefined (vendor specific)',
  136: 'OPTION_PANA_AGENT',
  137: 'OPTION_V4_LOST',
  138: 'OPTION_CAPWAP_AC_V4',
  139: 'OPTION-IPv4_Address-MoS',
  140: 'OPTION-IPv4_FQDN-MoS',
  141: 'SIP UA Configuration Service Domains',
  142: 'OPTION-IPv4_Address-ANDSF',
  143: 'OPTION-IPv6_Address-ANDSF',
  144: 'GeoLoc',
  150: 'TFTP Server Address',
  175: 'Etherboot (Tentatively Assigned - 2005-06-23)',
  176: 'IP Telephone (Tentatively Assigned - 2005-06-23)',
  177: 'Etherboot (Tentatively Assigned - 2005-06-23)',
  208: 'PXELINUX Magic',
  209: 'Configuration File',
  210: 'Path Prefix',
  211: 'Reboot Time',
  212: '6RD',
  213: 'Access Network Domain Name',
  220: 'Subnet Allocation',
  221: 'Virtual Subnet Selection',
  255: 'End',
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

  let dhcpMsgType = '';
  let isDhcpCookie = false;
  const magicCookieOffset = startOffset + 236;

  // Bytes 44-107: sname (64B), Bytes 108-235: file (128B).
  // RFC 2131/2132: for a complete fixed header the 4-byte Magic Cookie lives
  // at the fixed BOOTP offset 236 (immediately after file), never somewhere
  // inside sname/file text. Only a frame shorter than the 236-byte fixed
  // header (truncated/compact capture) falls back to locating the cookie in
  // the bytes that are actually present.
  const shortBootpFrame = reader.length < 236;
  let cookiePos = -1;
  if (shortBootpFrame) {
    const rest = reader.peekBytes(reader.remaining);
    for (let i = 0; i + 4 <= rest.length; i++) {
      if (rest[i] === 0x63 && rest[i + 1] === 0x82 && rest[i + 2] === 0x53 && rest[i + 3] === 0x63) {
        cookiePos = reader.absoluteOffset + i;
        break;
      }
    }
  } else {
    cookiePos = magicCookieOffset;
  }

  const snameLen =
    shortBootpFrame && cookiePos >= 0
      ? Math.max(0, Math.min(64, cookiePos - reader.absoluteOffset))
      : Math.min(64, reader.remaining);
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
  const fileLen =
    shortBootpFrame && cookiePos >= 0
      ? Math.max(0, Math.min(128, cookiePos - reader.absoluteOffset))
      : Math.min(128, reader.remaining);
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

  // Magic Cookie check at the fixed BOOTP offset 236 (44 + 64 + 128).
  // A pure BOOTP packet (RFC 951) has no magic cookie: its 64-byte
  // Vendor-Specific Area starts at offset 236 and is shown in full.
  if (
    cookiePos >= 0 &&
    reader.absoluteOffset === cookiePos &&
    reader.remaining >= 4 &&
    reader.peekUint32(0) === 0x63825363
  ) {
    const cookieOff = reader.absoluteOffset;
    reader.skip(4);
    isDhcpCookie = true;
    fields.push({
      name: 'Magic Cookie (DHCP)',
      value: 0x63825363,
      displayValue: 'DHCP (0x63825363)',
      offset: cookieOff,
      length: 4,
    });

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

          case 52: { // Option Overload (RFC 2132): bit 0 -> file, bit 1 -> sname
            if (optValBytes.length >= 1) {
              const overload = optValBytes[0] ?? 0;
              const overloadNames: string[] = [];
              if ((overload & 0x01) !== 0) overloadNames.push('file field');
              if ((overload & 0x02) !== 0) overloadNames.push('sname field');
              optDisplay = `0x${toHex(overload, 2).slice(2)} (${overloadNames.length > 0 ? overloadNames.join(' + ') : 'no overload'})`;
              optChildren.push({
                name: 'Overload Flags',
                value: overload,
                displayValue: `${toHex(overload, 2)} (${overloadNames.length > 0 ? overloadNames.join(' + ') : 'no overload'})`,
                offset: optOff + 2,
                length: 1,
              });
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
              const subName = DHCP_SUBOPTION_NAMES[subCode] ?? `Sub-option ${subCode}`;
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
  } else if (!shortBootpFrame && reader.absoluteOffset === magicCookieOffset && reader.remaining > 0) {
    // 纯 BOOTP (RFC 951): no magic cookie at offset 236, so the complete
    // 64-byte Vendor-Specific Area (vend) starts here.
    const vendLen = Math.min(64, reader.remaining);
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
