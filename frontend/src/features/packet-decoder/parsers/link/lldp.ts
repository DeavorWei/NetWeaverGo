// frontend/src/features/packet-decoder/parsers/link/lldp.ts
// LLDP (IEEE 802.1AB) parser: mandatory TLVs, Management Address, and the
// common IEEE 802.1 / IEEE 802.3 organization-specific TLVs.
import type { ParsedField, ParsedLayer, ParseContext } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, bytesToIPv4, bytesToIPv6, bytesToMac, bytesToString, toHex } from '../../engine/utils';

function hx(value: number, width: number): string {
  const raw = toHex(value, width);
  return '0x' + (raw.startsWith('0x') ? raw.slice(2) : raw);
}

export const LLDP_TLV_NAMES: Record<number, string> = {
  0: 'End of LLDPDU',
  1: 'Chassis ID',
  2: 'Port ID',
  3: 'Time To Live (TTL)',
  4: 'Port Description',
  5: 'System Name',
  6: 'System Description',
  7: 'System Capabilities',
  8: 'Management Address',
  9: 'Organizationally Specific TLV',
  127: 'Organizationally Specific TLV',
};

const CHASSIS_SUBTYPES: Record<number, string> = {
  1: 'Chassis Component',
  2: 'Interface Alias',
  3: 'Port Component',
  4: 'MAC Address',
  5: 'Network Address',
  6: 'Interface Name',
  7: 'Locally Assigned',
};

const PORT_SUBTYPES: Record<number, string> = {
  1: 'Interface Alias',
  2: 'Port Component',
  3: 'MAC Address',
  4: 'Network Address',
  5: 'Interface Name',
  6: 'Agent Circuit ID',
  7: 'Locally Assigned',
};

const MGMT_ADDR_SUBTYPES: Record<number, string> = {
  1: 'IPv4',
  2: 'IPv6',
  6: 'MAC (802)',
  7: 'Locally Assigned',
};

const IFNUM_SUBTYPES: Record<number, string> = {
  0: 'Unknown (0)',
  1: 'ifIndex (1)',
  2: 'System Port Number (2)',
  3: 'Locally Assigned (3)',
};

/** Capability bit list. */
function parseCapabilities(cap: number): string[] {
  const caps: string[] = [];
  if (cap & 0x0001) caps.push('Other');
  if (cap & 0x0002) caps.push('Repeater');
  if (cap & 0x0004) caps.push('Bridge (Switch)');
  if (cap & 0x0008) caps.push('WLAN Access Point');
  if (cap & 0x0010) caps.push('Router');
  if (cap & 0x0020) caps.push('Telephone');
  if (cap & 0x0040) caps.push('DOCSIS Cable Device');
  if (cap & 0x0080) caps.push('Station Only');
  // IEEE 802.1AB / Huawei LLDP doc: C-VLAN Component (bit 9 / 0x0100),
  // S-VLAN Component (bit 10 / 0x0200), TPMR (bit 11 / 0x0400).
  if (cap & 0x0100) caps.push('C-VLAN Component');
  if (cap & 0x0200) caps.push('S-VLAN Component');
  if (cap & 0x0400) caps.push('TPMR (Two-port MAC Relay)');
  return caps;
}

/** Format an LLDP network address (1-byte address family + address bytes). */
function formatNetworkAddress(addrBytes: Uint8Array): { display: string; family: string } {
  if (addrBytes.length < 1) return { display: '', family: 'Empty' };
  const family = addrBytes[0];
  const addr = addrBytes.subarray(1);
  if (family === 1 && addr.length === 4) return { display: bytesToIPv4(addr), family: 'IPv4' };
  if (family === 2 && addr.length === 16) return { display: bytesToIPv6(addr), family: 'IPv6' };
  return { display: `${family}: ${bytesToHex(addr)}`, family: `Family ${family}` };
}

/** Parse an ID TLV (Chassis ID / Port ID) body after the subtype byte. */
function parseIdValue(kind: 'chassis' | 'port', subtype: number, data: Uint8Array): string {
  // Chassis and Port ID subtypes differ: 4=MAC for Chassis / Network Address
  // for Port, 5=Network Address for Chassis / Interface Name for Port.
  if (kind === 'chassis') {
    if (subtype === 4 && data.length >= 6) return bytesToMac(data.subarray(0, 6));
    if (subtype === 5 && data.length >= 1) return formatNetworkAddress(data).display;
    if (subtype === 1 || subtype === 2 || subtype === 3 || subtype === 6 || subtype === 7) {
      return bytesToString(data);
    }
    return bytesToHex(data);
  }
  if (subtype === 3 && data.length >= 6) return bytesToMac(data.subarray(0, 6));
  if (subtype === 4 && data.length >= 1) return formatNetworkAddress(data).display;
  if (subtype === 5 || subtype === 1 || subtype === 2 || subtype === 6 || subtype === 7) {
    return bytesToString(data);
  }
  return bytesToHex(data);
}

/** TLV 8 Management Address (802.1AB 8.5.9). */
function parseManagementAddress(body: PacketReader, baseOffset: number): { display: string; children: ParsedField[] } {
  const children: ParsedField[] = [];
  if (body.remaining < 1) {
    return { display: '(truncated)', children };
  }
  const addrStrLen = body.readUint8();
  children.push({ name: 'Address String Length', value: addrStrLen, displayValue: `${addrStrLen} bytes (includes address family byte)`, offset: baseOffset, length: 1 });
  if (addrStrLen === 0 || body.remaining < 1) {
    return { display: '(no management address)', children };
  }
  let mgmtDisplay: string;
  const familyOffset = body.absoluteOffset;
  const family = body.readUint8();
  const addrLen = Math.max(0, Math.min(addrStrLen - 1, body.remaining));
  const addrBytes = body.readBytes(addrLen);
  let mgmtAddr = bytesToHex(addrBytes);
  const familyName = MGMT_ADDR_SUBTYPES[family] || `Subtype ${family}`;
  if (family === 1 && addrBytes.length === 4) mgmtAddr = bytesToIPv4(addrBytes);
  else if (family === 2 && addrBytes.length === 16) mgmtAddr = bytesToIPv6(addrBytes);
  else if (family === 6 && addrBytes.length === 6) mgmtAddr = bytesToMac(addrBytes);
  children.push({ name: 'Address Subtype', value: family, displayValue: `${family} (${familyName})`, offset: familyOffset, length: 1 });
  children.push({ name: 'Management Address', value: mgmtAddr, displayValue: mgmtAddr, offset: familyOffset + 1, length: addrLen });
  mgmtDisplay = `${familyName}: ${mgmtAddr}`;

  if (body.remaining >= 1) {
    const ifNumSubOffset = body.absoluteOffset;
    const ifNumSubtype = body.readUint8();
    children.push({ name: 'Interface Numbering Subtype', value: ifNumSubtype, displayValue: IFNUM_SUBTYPES[ifNumSubtype] || `${ifNumSubtype}`, offset: ifNumSubOffset, length: 1 });
  }
  if (body.remaining >= 4) {
    const ifNumOffset = body.absoluteOffset;
    const ifNumber = body.readUint32();
    children.push({ name: 'Interface Number', value: ifNumber, displayValue: `${ifNumber} (${hx(ifNumber, 8)})`, offset: ifNumOffset, length: 4 });
  }
  if (body.remaining >= 1) {
    const oidLenOffset = body.absoluteOffset;
    const oidLen = body.readUint8();
    children.push({ name: 'OID String Length', value: oidLen, displayValue: `${oidLen} bytes`, offset: oidLenOffset, length: 1 });
    const actualOidLen = Math.min(oidLen, body.remaining);
    if (actualOidLen > 0) {
      // The OID is an ASN.1 BER-encoded OBJECT IDENTIFIER; render its raw
      // octets as hex instead of treating them as a printable string.
      const oid = bytesToHex(body.readBytes(actualOidLen));
      children.push({ name: 'Object Identifier (OID)', value: oid, displayValue: oid, offset: oidLenOffset + 1, length: actualOidLen });
      mgmtDisplay += `, OID: ${oid}`;
    }
  }
  return { display: mgmtDisplay, children };
}

/** IEEE 802.1 (OUI 00:80:C2) organization-specific subtypes. */
function parse8021OrgTLV(subtype: number, data: Uint8Array, baseOffset: number): { display: string; children: ParsedField[] } {
  const children: ParsedField[] = [];
  let display: string;
  if (subtype === 1 && data.length >= 2) {
    // Port VLAN ID (PVID).
    const vid = ((data[0] ?? 0) << 8) | (data[1] ?? 0);
    display = `PVID: ${vid}`;
    children.push({ name: 'Port VLAN ID (PVID)', value: vid, displayValue: `${vid}`, offset: baseOffset, length: 2 });
  } else if (subtype === 2 && data.length >= 3) {
    // Port and Protocol VLAN ID (PPVID).
    const flags = data[0] ?? 0;
    const ppvid = ((data[1] ?? 0) << 8) | (data[2] ?? 0);
    const supported = (flags >> 1) & 1;
    const enabled = (flags >> 2) & 1;
    display = `PPVID: ${ppvid} (Supported: ${supported}, Enabled: ${enabled})`;
    children.push({ name: 'PPVID Flags', value: flags, displayValue: `Supported: ${supported}, Enabled: ${enabled}`, offset: baseOffset, length: 1 });
    children.push({ name: 'Port and Protocol VLAN ID', value: ppvid, displayValue: `${ppvid}`, offset: baseOffset + 1, length: 2 });
  } else if (subtype === 3 && data.length >= 3) {
    // VLAN Name: VID (2B) + name length (1B) + name.
    const vid = ((data[0] ?? 0) << 8) | (data[1] ?? 0);
    const nameLen = Math.min(data[2] ?? 0, data.length - 3);
    const name = bytesToString(data.subarray(3, 3 + nameLen));
    display = `VLAN ${vid} Name: "${name}"`;
    children.push({ name: 'VLAN Identifier (VID)', value: vid, displayValue: `${vid}`, offset: baseOffset, length: 2 });
    children.push({ name: 'VLAN Name', value: name, displayValue: `"${name}"`, offset: baseOffset + 3, length: nameLen });
  } else if (subtype === 4 && data.length >= 1) {
    // Protocol Identity: 1-byte length + protocol identity octets.
    const protoLen = Math.min(data[0] ?? 0, data.length - 1);
    const proto = data.subarray(1, 1 + protoLen);
    const protoText = bytesToString(proto);
    const protoHex = bytesToHex(proto);
    display = `Protocol Identity (${protoLen}B): ${protoText || protoHex}`;
    children.push({ name: 'Protocol Identity Length', value: data[0] ?? 0, displayValue: `${data[0] ?? 0} bytes`, offset: baseOffset, length: 1 });
    children.push({ name: 'Protocol Identity', value: proto, displayValue: `${protoText} (${protoHex})`, offset: baseOffset + 1, length: protoLen });
  } else if (subtype === 5 && data.length >= 4) {
    // VID Usage Digest: 4-octet digest.
    const digest = data.subarray(0, 4);
    const digestHex = bytesToHex(digest);
    display = `VID Usage Digest: ${digestHex}`;
    children.push({ name: 'VID Usage Digest', value: digest, displayValue: digestHex, offset: baseOffset, length: 4 });
  } else if (subtype === 6 && data.length >= 2) {
    // Management VID: 2-octet VLAN Identifier.
    const mgmtVid = ((data[0] ?? 0) << 8) | (data[1] ?? 0);
    display = `Management VID: ${mgmtVid}`;
    children.push({ name: 'Management VID', value: mgmtVid, displayValue: `${mgmtVid}`, offset: baseOffset, length: 2 });
  } else if (subtype === 7 && data.length >= 5) {
    // Link Aggregation: bit0 Capable, bit1 Enabled (Huawei 802.1 doc);
    // aggregated port ID is 4 octets.
    const status = data[0] ?? 0;
    const capable = status & 0x01;
    const enabled = (status >> 1) & 0x01;
    const portId = (((data[1] ?? 0) << 24) | ((data[2] ?? 0) << 16) | ((data[3] ?? 0) << 8) | (data[4] ?? 0)) >>> 0;
    display = `Link Aggregation: Capable ${capable}, Enabled ${enabled}, Aggregated Port ${portId}`;
    children.push({ name: 'Aggregation Status', value: status, displayValue: `Capable: ${capable}, Enabled: ${enabled}`, offset: baseOffset, length: 1 });
    children.push({ name: 'Aggregated Port ID', value: portId, displayValue: `${portId}`, offset: baseOffset + 1, length: 4 });
  } else {
    display = `802.1 Subtype ${subtype}: ${bytesToHex(data)}`;
    children.push({ name: 'Value', value: bytesToHex(data), displayValue: bytesToHex(data), offset: baseOffset, length: data.length });
  }
  return { display, children };
}

/** IEEE 802.3 (OUI 00:12:0F) organization-specific subtypes. */
function parse8023OrgTLV(subtype: number, data: Uint8Array, baseOffset: number): { display: string; children: ParsedField[] } {
  const children: ParsedField[] = [];
  let display: string;
  if (subtype === 1 && data.length >= 5) {
    // MAC/PHY Configuration/Status.
    const autoNegByte = data[0] ?? 0;
    const support = autoNegByte & 0x01;
    const status = (autoNegByte >> 1) & 0x01;
    const mauType = ((data[3] ?? 0) << 8) | (data[4] ?? 0);
    display = `MAC/PHY: AutoNeg ${status ? 'enabled' : 'disabled'} (support: ${support}), Oper MAU ${hx(mauType, 4)}`;
    children.push({ name: 'Auto-Negotiation Support/Status', value: autoNegByte, displayValue: `Support: ${support}, Status: ${status}`, offset: baseOffset, length: 1 });
    children.push({ name: 'PMD Auto-Negotiation Advertised Capability', value: bytesToHex(data.subarray(1, 3)), displayValue: bytesToHex(data.subarray(1, 3)), offset: baseOffset + 1, length: 2 });
    children.push({ name: 'Operational MAU Type', value: mauType, displayValue: `${hx(mauType, 4)}`, offset: baseOffset + 3, length: 2 });
  } else if (subtype === 2 && data.length >= 3) {
    // Power Via MDI (Power over Ethernet).
    const mdiByte = data[0] ?? 0;
    const powerPair = data[1] ?? 0;
    const powerClass = data[2] ?? 0;
    const isPse = (mdiByte & 0x01) === 1;
    display = `Power Via MDI: ${isPse ? 'PSE' : 'PD'}, Class ${powerClass & 0x0f}`;
    children.push({ name: 'MDI Power Support', value: mdiByte, displayValue: `Port Class: ${isPse ? 'PSE' : 'PD'}, PSE Power Support: ${(mdiByte >> 1) & 1}, Power State (Enabled): ${(mdiByte >> 2) & 1}, Pair Control: ${(mdiByte >> 3) & 1}`, offset: baseOffset, length: 1 });
    children.push({ name: 'Power Pair', value: powerPair, displayValue: `${powerPair}`, offset: baseOffset + 1, length: 1 });
    children.push({ name: 'Power Class', value: powerClass, displayValue: `${powerClass & 0x0f}`, offset: baseOffset + 2, length: 1 });
  } else if (subtype === 3 && data.length >= 5) {
    // Link Aggregation (deprecated 802.3 TLV with the same bit order as
    // 802.1 subtype 7: bit0 Capable, bit1 Enabled).
    const status = data[0] ?? 0;
    const capable = status & 0x01;
    const enabled = (status >> 1) & 0x01;
    const portId = (((data[1] ?? 0) << 24) | ((data[2] ?? 0) << 16) | ((data[3] ?? 0) << 8) | (data[4] ?? 0)) >>> 0;
    display = `Link Aggregation: Capable ${capable}, Enabled ${enabled}, Port ${portId}`;
    children.push({ name: 'Aggregation Status', value: status, displayValue: `Capability: ${capable}, Enabled: ${enabled}`, offset: baseOffset, length: 1 });
    children.push({ name: 'Aggregated Port ID', value: portId, displayValue: `${portId}`, offset: baseOffset + 1, length: 4 });
  } else if (subtype === 4 && data.length >= 2) {
    // Maximum Frame Size.
    const maxFrame = ((data[0] ?? 0) << 8) | (data[1] ?? 0);
    display = `Max Frame Size: ${maxFrame} bytes`;
    children.push({ name: 'Maximum Frame Size', value: maxFrame, displayValue: `${maxFrame} bytes`, offset: baseOffset, length: 2 });
  } else {
    display = `802.3 Subtype ${subtype}: ${bytesToHex(data)}`;
    children.push({ name: 'Value', value: bytesToHex(data), displayValue: bytesToHex(data), offset: baseOffset, length: data.length });
  }
  return { display, children };
}

/**
 * LLDP parser.
 */
export function parseLLDP(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 2) {
    return null;
  }

  const startOffset = reader.absoluteOffset;
  const initialCursor = reader.cursor;

  let chassisIdStr = '';
  let portIdStr = '';
  let sysNameStr = '';
  let mgmtAddrStr = '';
  let sawEnd = false;

  while (reader.remaining >= 2 && !sawEnd) {
    const tlvStart = reader.absoluteOffset;
    const tlvHeader = reader.readUint16();
    const tlvType = (tlvHeader >> 9) & 0x7f;
    const tlvLen = tlvHeader & 0x01ff;

    if (tlvLen > reader.remaining) {
      break; // malformed TLV length
    }

    const baseCursor = reader.cursor;
    const body = reader.createSubReader(tlvLen);
    const tlvName = LLDP_TLV_NAMES[tlvType] || `Custom TLV (${tlvType})`;
    const children: ParsedField[] = [
      { name: 'TLV Type', value: tlvType, displayValue: `${tlvType} (${tlvName})`, offset: tlvStart, length: 2, bitOffset: 0, bitLength: 7 },
      { name: 'TLV Length', value: tlvLen, displayValue: `${tlvLen} bytes`, offset: tlvStart, length: 2, bitOffset: 7, bitLength: 9 },
    ];
    let displayValue = '';

    if (tlvType === 0) {
      // End of LLDPDU.
      displayValue = 'End of LLDPDU (0 bytes)';
      sawEnd = true;
    } else if (tlvLen === 0 && (tlvType === 1 || tlvType === 2)) {
      // Guard: zero-length Chassis/Port ID, never read out of bounds.
      displayValue = '(malformed: zero-length)';
    } else if (tlvType === 1 || tlvType === 2) {
      // Chassis ID / Port ID.
      const subtype = body.readUint8();
      const data = body.readRemaining();
      const subtypeName = tlvType === 1
        ? (CHASSIS_SUBTYPES[subtype] || `Subtype ${subtype}`)
        : (PORT_SUBTYPES[subtype] || `Subtype ${subtype}`);
      const value = parseIdValue(tlvType === 1 ? 'chassis' : 'port', subtype, data);
      displayValue = `${subtypeName}: ${value}`;
      if (tlvType === 1) chassisIdStr = value;
      else portIdStr = value;
      children.push({ name: tlvType === 1 ? 'Chassis ID Subtype' : 'Port ID Subtype', value: subtype, displayValue: `${subtype} (${subtypeName})`, offset: tlvStart + 2, length: 1 });
      children.push({ name: tlvType === 1 ? 'Chassis ID' : 'Port ID', value, displayValue: value, offset: tlvStart + 3, length: Math.max(0, tlvLen - 1) });
    } else if (tlvType === 3) {
      // Time To Live.
      if (body.remaining >= 2) {
        const ttl = body.readUint16();
        displayValue = `${ttl} seconds`;
        children.push({ name: 'TTL (Seconds)', value: ttl, displayValue: `${ttl}s`, offset: tlvStart + 2, length: 2 });
      }
    } else if (tlvType === 4 || tlvType === 5 || tlvType === 6) {
      // Port Description / System Name / System Description.
      const strVal = bytesToString(body.readRemaining());
      displayValue = `"${strVal}"`;
      if (tlvType === 5) sysNameStr = strVal;
      children.push({ name: tlvName, value: strVal, displayValue: `"${strVal}"`, offset: tlvStart + 2, length: tlvLen });
    } else if (tlvType === 7) {
      // System Capabilities.
      if (body.remaining >= 4) {
        const sysCap = body.readUint16();
        const enabledCap = body.readUint16();
        const sysList = parseCapabilities(sysCap);
        const enList = parseCapabilities(enabledCap);
        displayValue = `Capabilities: [${sysList.join(', ')}], Enabled: [${enList.join(', ')}]`;
        children.push({ name: 'System Capabilities', value: sysCap, displayValue: `${hx(sysCap, 4)} (${sysList.join(', ')})`, offset: tlvStart + 2, length: 2 });
        children.push({ name: 'Enabled Capabilities', value: enabledCap, displayValue: `${hx(enabledCap, 4)} (${enList.join(', ')})`, offset: tlvStart + 4, length: 2 });
      } else {
        displayValue = bytesToHex(body.readRemaining());
      }
    } else if (tlvType === 8) {
      // Management Address (complete).
      const mgmt = parseManagementAddress(body, tlvStart + 2);
      displayValue = mgmt.display;
      mgmtAddrStr = mgmt.display;
      children.push(...mgmt.children);
    } else if (tlvType === 127) {
      // Organization-specific TLV: OUI (3B) + subtype (1B) + data.
      if (body.remaining >= 4) {
        const ouiOffset = tlvStart + 2;
        const ouiBytes = body.readBytes(3);
        const oui = bytesToHex(ouiBytes).toLowerCase();
        const subtype = body.readUint8();
        const data = body.readRemaining();
        children.push({ name: 'Organization OUI', value: bytesToHex(ouiBytes), displayValue: `${oui.toUpperCase()} (${oui === '0080c2' ? 'IEEE 802.1' : oui === '00120f' ? 'IEEE 802.3' : 'Vendor'})`, offset: ouiOffset, length: 3 });
        children.push({ name: 'Organization Subtype', value: subtype, displayValue: `${subtype}`, offset: ouiOffset + 3, length: 1 });
        let org = { display: `${oui.toUpperCase()} Subtype ${subtype}`, children: [] as ParsedField[] };
        if (oui === '0080c2') org = parse8021OrgTLV(subtype, data, ouiOffset + 4);
        else if (oui === '00120f') org = parse8023OrgTLV(subtype, data, ouiOffset + 4);
        else org.children.push({ name: 'Value', value: bytesToHex(data), displayValue: bytesToHex(data), offset: ouiOffset + 4, length: data.length });
        displayValue = org.display;
        children.push(...org.children);
      } else {
        displayValue = bytesToHex(body.readRemaining());
      }
    } else {
      // Unknown TLV: raw hex.
      const data = body.readRemaining();
      displayValue = bytesToHex(data);
      children.push({ name: 'Value', value: bytesToHex(data), displayValue: bytesToHex(data), offset: tlvStart + 2, length: tlvLen });
    }

    // Align the parent reader past the bounded TLV.
    const consumed = reader.cursor - baseCursor;
    if (consumed === 0) reader.skip(tlvLen);
    else if (consumed !== tlvLen) reader.seek(baseCursor + tlvLen);

    reader.customField(`TLV: ${tlvName}`, tlvType, displayValue, tlvStart, 2 + tlvLen, {
      description: `LLDP TLV (Type: ${tlvType}, Length: ${tlvLen})`,
      children,
    });

    if (tlvType === 0) break;
  }

  const headerLength = reader.cursor - initialCursor;
  let summary = 'LLDP';
  if (sysNameStr) summary += `, SysName: ${sysNameStr}`;
  if (chassisIdStr) summary += `, Chassis: ${chassisIdStr}`;
  if (portIdStr) summary += `, Port: ${portIdStr}`;
  if (mgmtAddrStr) summary += `, Mgmt: ${mgmtAddrStr}`;

  context.metadata['lldpSystemName'] = sysNameStr;
  context.metadata['lldpChassisId'] = chassisIdStr;
  context.metadata['lldpPortId'] = portIdStr;
  context.metadata['lldpMgmtAddress'] = mgmtAddrStr;

  return {
    id: `layer_lldp_${startOffset}`,
    protocol: 'LLDP',
    layerCategory: 'Link',
    summary,
    headerLength,
    offset: startOffset,
    length: headerLength,
    fields: reader.fields,
    payload: null,
    nextProtocol: null,
    docKey: 'cd_feature_lldp_message_format',
    color: '#06b6d4',
  };
}

// Registration.
registry.register('lldp', parseLLDP, ['802.1ab']);
registry.registerEtherType(0x88cc, 'lldp');
