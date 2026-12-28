// frontend/src/features/packet-decoder/parsers/mpls/mplsPing.ts
/**
 * MPLS LSP Ping / Traceroute parser (RFC 8029, ex RFC 4379) - Phase 4A.
 *
 * 32-byte echo header, top-level TLVs (Target FEC Stack, Downstream
 * Mapping, Downstream Detailed Mapping, Pad, Interface & Label Stack,
 * Errored TLVs, Reply TOS, Source Address) and the Target FEC sub-TLV
 * family. Every TLV and sub-TLV is padded to a 4-byte boundary
 * (pad = (4 - (len % 4)) % 4); timestamps use bytesToNtpTime.
 */
import type { ParsedField, ParsedLayer, ParseContext } from '../../engine/types';
import { PacketReader } from "../../engine/PacketReader";
import { registry } from "../../engine/registry";
import { bytesToHex, bytesToIPv4, bytesToIPv6, bytesToNtpTime, toHex } from "../../engine/utils";

/** Echo message types (RFC 8029 Section 3; 3 is a vendor extension). */
export const MPLS_ECHO_MSG_TYPES: Record<number, string> = {
  1: 'MPLS Echo Request',
  2: 'MPLS Echo Reply',
  3: 'MPLS Echo Notification (vendor extension)',
};

/** Reply modes. */
export const MPLS_ECHO_REPLY_MODES: Record<number, string> = {
  1: 'Do not reply',
  2: 'Reply via an IPv4/IPv6 UDP packet',
  3: 'Reply via an IPv4/IPv6 UDP packet with Router Alert',
  4: 'Reply via application-level control channel',
};

/** Return codes (RFC 8029 Section 3.1). */
export const MPLS_ECHO_RETURN_CODES: Record<number, string> = {
  0: 'No return code',
  1: 'Malformed echo request received',
  2: 'One or more of the TLVs was not understood',
  3: 'Replying router is an egress for the FEC at stack-depth <RSC>',
  4: 'Replying router has no mapping for the FEC at stack-depth <RSC>',
  5: 'Downstream Mapping Mismatch',
  6: 'Upstream Interface Index Unknown',
  8: 'Label switched at stack-depth <RSC>',
  9: 'Label switched but no MPLS forwarding at stack-depth <RSC>',
  10: 'Mapping for this FEC is not the given label at stack-depth <RSC>',
  11: 'No label entry at stack-depth <RSC>',
  12: 'Protocol not associated with interface at FEC stack-depth <RSC>',
  13: 'Premature termination of ping due to label stack shrinking to a single label',
  14: 'See DDMAP TLV for Return Code and Return Subcode',
  15: 'Label switched with FEC change',
};

/** Top-level TLV names (RFC 8029 Section 3.3-3.9). */
export const MPLS_ECHO_TLV_NAMES: Record<number, string> = {
  1: 'Target FEC Stack',
  2: 'Downstream Mapping (DSMAP, deprecated)',
  3: 'Pad',
  5: 'Vendor Enterprise Number',
  7: 'Interface and Label Stack',
  9: 'Errored TLVs',
  10: 'Reply TOS Octet',
  16: 'Source Address',
  20: 'Downstream Detailed Mapping (DDMAP)',
  64512: 'Vendor Private (64512)',
};

/** Label-protocol field names (Downstream label entries). */
const LABEL_PROTOCOLS: Record<number, string> = {
  0: 'Unknown',
  1: 'Static',
  2: 'BGP',
  3: 'LDP',
  4: 'RSVP-TE',
  5: 'Static (with ELC)',
};

/** Multipath types (RFC 8029 6.2.6). */
const MULTIPATH_TYPES: Record<number, string> = {
  0: 'No multipath',
  2: 'IP addresses',
  4: 'IP address range',
  8: 'Bit-masked IP address set',
  9: 'Bit-masked label set',
};

/** 4-byte padding rule enforced on every TLV and sub-TLV. */
function pad4(len: number): number {
  return (4 - (len % 4)) % 4;
}

/** Bit-field child helper. */
function bitField(
  name: string,
  value: number,
  displayValue: string,
  offset: number,
  length: number,
  bitOffset: number,
  bitLength: number,
  description?: string,
): ParsedField {
  return { name, value, displayValue, offset, length, bitOffset, bitLength, description };
}

/** Decode one 4-byte downstream label stack entry (label + protocol). */
function parseLabelEntry(reader: PacketReader, fields: ParsedField[], idx: number): void {
  const off = reader.absoluteOffset;
  const w = reader.readUint32();
  const label = (w >>> 12) & 0xfffff;
  // FIX (RFC 8029 Section 3.3.1): a downstream label stack entry is a 20-bit
  // label plus a 12-bit protocol / address type - there is no EXP or S bit.
  const proto = w & 0x0fff;
  fields.push({
    name: "Label Stack Entry #" + (idx + 1),
    value: label,
    displayValue: "Label: " + label + ", Protocol: " + (LABEL_PROTOCOLS[proto] ?? String(proto)),
    offset: off,
    length: 4,
    children: [
      bitField('Label', label, String(label), off, 4, 0, 20),
      bitField('Protocol', proto, LABEL_PROTOCOLS[proto] ?? String(proto), off, 4, 20, 12),
    ],
  });
}

/** Decode one 4-byte MPLS label stack entry (label + EXP/S/TTL). */
function parseMplsLabelEntry(reader: PacketReader, fields: ParsedField[], idx: number): void {
  const off = reader.absoluteOffset;
  const w = reader.readUint32();
  const label = (w >>> 12) & 0xfffff;
  const exp = (w >>> 9) & 0x07;
  const sBit = (w >>> 8) & 0x01;
  const ttl = w & 0xff;
  fields.push({
    name: "Label Stack Entry #" + (idx + 1),
    value: label,
    displayValue: "Label: " + label + ", EXP: " + exp + ", S: " + sBit + ", TTL: " + ttl,
    offset: off,
    length: 4,
    children: [
      bitField('Label', label, String(label), off, 4, 0, 20),
      bitField('EXP (Traffic Class)', exp, String(exp), off, 4, 20, 3),
      bitField('S (Bottom of Stack)', sBit, String(sBit), off, 4, 23, 1),
      bitField('TTL', ttl, String(ttl), off, 4, 24, 8),
    ],
  });
}

/** Decode one 4-byte Nil-FEC label entry (no TTL, per RFC 6424). */
function parseNilLabelEntry(reader: PacketReader, fields: ParsedField[], idx: number): void {
  const off = reader.absoluteOffset;
  const w = reader.readUint32();
  const label = (w >>> 12) & 0xfffff;
  const tc = (w >>> 9) & 0x07;
  const sBit = (w >>> 8) & 0x01;
  const ttl = w & 0xff;
  fields.push({
    name: "Nil FEC Label #" + (idx + 1),
    value: label,
    displayValue: "Label: " + label + ", TC: " + tc + ", S: " + sBit + (ttl === 0 ? "" : ", TTL: " + ttl),
    offset: off,
    length: 4,
  });
}

/** Read a route distinguisher (8 bytes) display string. */
function rdDisplay(bytes: Uint8Array): string {
  if (bytes.length < 8) return bytesToHex(bytes);
  const type = (((bytes[0] ?? 0) << 8) | (bytes[1] ?? 0)) >>> 0;
  if (type === 0) {
    const admin = (((bytes[2] ?? 0) << 8) | (bytes[3] ?? 0)) >>> 0;
    return "Type 0: " + admin + ":" + ((((bytes[4] ?? 0) << 24) | ((bytes[5] ?? 0) << 16) | ((bytes[6] ?? 0) << 8) | (bytes[7] ?? 0)) >>> 0);
  }
  if (type === 1) {
    return "Type 1: " + bytesToIPv4(bytes.subarray(2, 6)) + ":" + (((bytes[6] ?? 0) << 8) | (bytes[7] ?? 0));
  }
  if (type === 2) {
    return "Type 2: " + ((((bytes[2] ?? 0) << 24) | ((bytes[3] ?? 0) << 16) | ((bytes[4] ?? 0) << 8) | (bytes[5] ?? 0)) >>> 0) + ":" + (((bytes[6] ?? 0) << 8) | (bytes[7] ?? 0));
  }
  return "Raw: " + bytesToHex(bytes);
}

/** Decode a Type 8/9 bit-masked multipath set (prefix + bitmask). */
function parseBitMasked(sub: PacketReader, mpType: number, mpLen: number, offset: number, fields: ParsedField[]): void {
  if (mpType !== 8 && mpType !== 9) return;
  if (mpType === 8) {
    // IPv4: 4-byte base prefix + (2^(32-prefixlen)) bit mask; decode only
    // the common /24../27 window compactly.
    if (mpLen >= 4) {
      const base = sub.readBytes(4);
      const mask = sub.readBytes(Math.max(0, Math.min(mpLen - 4, 32)));
      fields.push({
        name: "Multipath Information (bit-masked IP set)",
        value: mask,
        displayValue: "Base: " + bytesToIPv4(base) + ", Mask: " + bytesToHex(mask),
        offset,
        length: mpLen,
      });
    }
  } else {
    const info = sub.readBytes(mpLen);
    fields.push({
      name: "Multipath Information (bit-masked label set)",
      value: info,
      displayValue: bytesToHex(info),
      offset,
      length: mpLen,
    });
  }
}

/** Decode the inline multipath field of a deprecated DSMAP TLV. */
function parseDsmapMultipath(sub: PacketReader, fields: ParsedField[]): void {
  if (sub.remaining < 1) return;
  const mpOffset = sub.absoluteOffset;
  const mpType = sub.readUint8();
  const typeName = MULTIPATH_TYPES[mpType] ?? "Type " + mpType;
  if (mpType === 0) {
    fields.push({
      name: "Multipath Type",
      value: mpType,
      displayValue: typeName,
      offset: mpOffset,
      length: 1,
    });
    return;
  }
  if (sub.remaining >= 3) {
    const mpLen = sub.readUint16();
    const mbz = sub.readUint8();
    const infoOffset = sub.absoluteOffset;
    parseBitMasked(sub, mpType, Math.min(mpLen, sub.remaining), infoOffset, fields);
    sub.skip(Math.max(0, mpLen - (sub.absoluteOffset - infoOffset)));
    fields.push({
      name: "Multipath Type",
      value: mpType,
      displayValue: typeName + ", Length: " + mpLen + ", MBZ: " + toHex(mbz, 2),
      offset: mpOffset,
      length: sub.absoluteOffset - mpOffset,
    });
  }
}

/** Decode a deprecated DSMAP (TLV type 2) body. */
function parseDsmap(sub: PacketReader, fields: ParsedField[]): void {
  if (sub.remaining >= 4) {
    const mtuOffset = sub.absoluteOffset;
    const mtu = sub.readUint16();
    const addrType = sub.readUint8();
    const dsFlags = sub.readUint8();
    const addrNames: Record<number, string> = {
      1: 'IPv4 Numbered', 2: 'IPv4 Unnumbered', 3: 'IPv6 Numbered', 4: 'IPv6 Unnumbered', 5: 'LSR Router ID (legacy)',
    };
    fields.push({
      name: "MTU",
      value: mtu,
      displayValue: mtu + " bytes",
      offset: mtuOffset,
      length: 2,
    });
    fields.push({
      name: "Address Type",
      value: addrType,
      displayValue: (addrNames[addrType] ?? "Type " + addrType) + " (" + addrType + ")",
      offset: mtuOffset + 2,
      length: 1,
    });
    fields.push({
      name: "DS Flags",
      value: dsFlags,
      displayValue: toHex(dsFlags, 2) + ((dsFlags & 0x01) !== 0 ? " (N: treat as non-IP)" : "") + ((dsFlags & 0x02) !== 0 ? " (I: Interface & Label Stack object requested)" : ""),
      offset: mtuOffset + 3,
      length: 1,
    });

    // Downstream address + interface address (or router ID + interface index).
    // Type 4 (IPv6 Unnumbered) has a 16-byte IPv6 Downstream IP Address but
    // only a 4-byte interface index; only Type 3 has a 16-byte interface address.
    const dsAddrLen = addrType === 3 || addrType === 4 ? 16 : 4;
    const ifAddrLen = addrType === 3 ? 16 : 4;
    if (sub.remaining >= dsAddrLen + ifAddrLen) {
      const addrOffset = sub.absoluteOffset;
      const dsAddr = sub.readBytes(dsAddrLen);
      const ifAddr = sub.readBytes(ifAddrLen);
      fields.push({
        name: "Downstream Address",
        value: dsAddr,
        displayValue: dsAddrLen === 16 ? bytesToIPv6(dsAddr) : bytesToIPv4(dsAddr),
        offset: addrOffset,
        length: dsAddr.length,
      });
      fields.push({
        name: addrType === 5 ? "Downstream Router ID / Interface Number" : "Downstream Interface Address",
        value: ifAddr,
        displayValue: addrType === 5
          ? "Router ID: " + bytesToIPv4(ifAddr.subarray(0, 4))
          : ifAddrLen === 16 ? bytesToIPv6(ifAddr) : bytesToIPv4(ifAddr),
        offset: addrOffset + dsAddr.length,
        length: ifAddr.length,
      });
    }
    parseDsmapMultipath(sub, fields);
    // Remaining bytes: 4-byte label/protocol entries.
    let idx = 0;
    while (sub.remaining >= 4) {
      parseLabelEntry(sub, fields, idx);
      idx++;
    }
    if (sub.remaining > 0) {
      const rest = sub.readRemaining();
      fields.push({ name: "Trailing (unparsed)", value: rest, displayValue: bytesToHex(rest), offset: sub.absoluteOffset - rest.length, length: rest.length });
    }
  }
}

/** Decode a DDMAP (TLV type 20) body including its sub-TLVs. */
function parseDdmap(sub: PacketReader, fields: ParsedField[]): void {
  if (sub.remaining < 4) return;
  const mtuOffset = sub.absoluteOffset;
  const mtu = sub.readUint16();
  const addrType = sub.readUint8();
  const dsFlags = sub.readUint8();
  const addrNames: Record<number, string> = {
    1: 'IPv4 Numbered', 2: 'IPv4 Unnumbered', 3: 'IPv6 Numbered', 4: 'IPv6 Unnumbered',
  };
  fields.push({
    name: "MTU",
    value: mtu,
    displayValue: mtu + " bytes",
    offset: mtuOffset,
    length: 2,
  });
  fields.push({
    name: "Address Type",
    value: addrType,
    displayValue: (addrNames[addrType] ?? "Type " + addrType) + " (" + addrType + ")",
    offset: mtuOffset + 2,
    length: 1,
  });
  fields.push({
    name: "DS Flags",
    value: dsFlags,
    displayValue: toHex(dsFlags, 2) + ((dsFlags & 0x01) !== 0 ? " (N: treat as non-IP)" : "") + ((dsFlags & 0x02) !== 0 ? " (I: Interface & Label Stack object requested)" : ""),
    offset: mtuOffset + 3,
    length: 1,
  });

  // Type 4 (IPv6 Unnumbered): 16-byte IPv6 Downstream IP Address + 4-byte
  // interface index. Only Type 3 (IPv6 Numbered) has a 16-byte interface address.
  const dsAddrLen = addrType === 3 || addrType === 4 ? 16 : 4;
  const ifAddrLen = addrType === 3 ? 16 : 4;
  if (sub.remaining >= dsAddrLen + ifAddrLen) {
    const addrOffset = sub.absoluteOffset;
    const dsAddr = sub.readBytes(dsAddrLen);
    const ifAddr = sub.readBytes(ifAddrLen);
    fields.push({
      name: "Downstream Address",
      value: dsAddr,
      displayValue: dsAddrLen === 16 ? bytesToIPv6(dsAddr) : bytesToIPv4(dsAddr),
      offset: addrOffset,
      length: dsAddr.length,
    });
    fields.push({
      name: "Downstream Interface Address",
      value: ifAddr,
      displayValue: ifAddrLen === 16 ? bytesToIPv6(ifAddr) : bytesToIPv4(ifAddr),
      offset: addrOffset + dsAddr.length,
      length: ifAddr.length,
    });
  }
  if (sub.remaining >= 4) {
    const returnCode = sub.readUint8();
    const returnSubcode = sub.readUint8();
    const subTlvLen = sub.readUint16();
    fields.push({
      name: "Return Code",
      value: returnCode,
      displayValue: (MPLS_ECHO_RETURN_CODES[returnCode] ?? "Code " + returnCode) + " (" + returnCode + ")",
      offset: sub.absoluteOffset - 4,
      length: 1,
    });
    fields.push({
      name: "Return Subcode",
      value: returnSubcode,
      displayValue: String(returnSubcode) + (returnSubcode > 0 ? " (stack-depth)" : ""),
      offset: sub.absoluteOffset - 3,
      length: 1,
    });
    fields.push({
      name: "Sub-TLV Length",
      value: subTlvLen,
      displayValue: subTlvLen + " bytes",
      offset: sub.absoluteOffset - 2,
      length: 2,
    });
  }

  // DDMAP sub-TLVs: Type 2B + Length 2B + value, 4-byte padded.
  let subIdx = 0;
  while (sub.remaining >= 4) {
    const stStart = sub.absoluteOffset;
    const stType = sub.readUint16();
    const stLen = sub.readUint16();
    if (stLen > sub.remaining) {
      fields.push({
        name: "Malformed DDMAP Sub-TLV",
        value: stType,
        displayValue: "Type " + stType + ", length " + stLen + " exceeds remaining " + sub.remaining + " bytes",
        offset: stStart,
        length: sub.remaining + 4,
        isError: true,
        tags: ["Malformed"],
      });
      break;
    }
    const stBody = sub.createSubReader(stLen);
    const children: ParsedField[] = [
      { name: 'Sub-TLV Type', value: stType, displayValue: String(stType), offset: stStart, length: 2 },
      { name: 'Sub-TLV Length', value: stLen, displayValue: stLen + ' bytes', offset: stStart + 2, length: 2 },
    ];
    if (stType === 1 && stBody.remaining >= 4) {
      const mpOffset = stBody.absoluteOffset;
      const mpType = stBody.readUint8();
      const mpLen = stBody.readUint16();
      const mbz = stBody.readUint8();
      const infoOffset = stBody.absoluteOffset;
      parseBitMasked(stBody, mpType, Math.min(mpLen, stBody.remaining), infoOffset, children);
      children.push({
        name: "Multipath Data",
        value: mpType,
        displayValue: (MULTIPATH_TYPES[mpType] ?? "Type " + mpType) + ", Length: " + mpLen + ", MBZ: " + toHex(mbz, 2),
        offset: mpOffset,
        length: stBody.absoluteOffset - mpOffset,
      });
    } else if (stType === 2) {
      let idx = 0;
      while (stBody.remaining >= 4) {
        parseLabelEntry(stBody, children, idx);
        idx++;
      }
    } else if (stType === 3) {
      // FEC stack change records: Operation 1B + Reserved 3B + FEC type 2B +
      // FEC length 2B + FEC element.
      let rec = 0;
      while (stBody.remaining >= 8) {
        const recOffset = stBody.absoluteOffset;
        const op = stBody.readUint8();
        stBody.readUint24();
        const fecType = stBody.readUint16();
        const fecLen = stBody.readUint16();
        let fecDisplay = "FEC type " + fecType + ", length " + fecLen;
        if (fecLen > 0 && fecLen <= stBody.remaining) {
          const fecBody = stBody.readBytes(fecLen);
          fecDisplay = "FEC type " + fecType + " (" + fecLen + "B): " + bytesToHex(fecBody.subarray(0, 8));
        }
        children.push({
          name: "FEC Stack Change #" + (rec + 1),
          value: op,
          displayValue: "Operation: " + (op === 1 ? "Push (1)" : op === 2 ? "Pop (2)" : String(op)) + ", " + fecDisplay,
          offset: recOffset,
          length: 8 + (fecLen > 0 ? fecLen : 0),
          children: [
            bitField('FEC Operation', op, String(op), recOffset, 1, 0, 8),
            bitField('FEC Element Type', fecType, String(fecType), recOffset + 4, 2, 0, 16),
            bitField('FEC Element Length', fecLen, String(fecLen), recOffset + 6, 2, 0, 16),
          ],
        });
        rec++;
      }
    } else if (stBody.remaining > 0) {
      const rest = stBody.readRemaining();
      children.push({ name: "Sub-TLV Value", value: rest, displayValue: bytesToHex(rest), offset: stBody.absoluteOffset - rest.length, length: rest.length });
    }
    fields.push({
      name: "DDMAP Sub-TLV: " + (stType === 1 ? "Multipath Data" : stType === 2 ? "Label Stack" : stType === 3 ? "FEC Stack Change" : "Type " + stType) + " #" + (subIdx + 1),
      value: stType,
      displayValue: (4 + stLen) + " bytes",
      offset: stStart,
      length: 4 + stLen,
      children,
    });
    const pad = pad4(stLen);
    if (pad > 0 && sub.remaining >= pad) {
      const padOffset = sub.absoluteOffset;
      sub.skip(pad);
      fields.push({
        name: "Sub-TLV Alignment Padding",
        value: pad,
        displayValue: pad + " bytes to the 4-byte boundary (RFC 8029)",
        offset: padOffset,
        length: pad,
      });
    }
    subIdx++;
  }
  if (sub.remaining > 0) {
    const rest = sub.readRemaining();
    fields.push({ name: "Trailing (unparsed)", value: rest, displayValue: bytesToHex(rest), offset: sub.absoluteOffset - rest.length, length: rest.length });
  }
}

/** Decode one Target FEC Stack sub-TLV body into `children`. */
function parseFecBody(sub: PacketReader, subType: number, children: ParsedField[]): void {
  const rem = sub.remaining;
  const valOff = sub.absoluteOffset;
  if (subType === 1 && rem >= 5) {
    const ip = sub.readBytes(4);
    const plen = sub.readUint8();
    children.push({ name: 'LDP IPv4 Prefix', value: plen, displayValue: bytesToIPv4(ip) + '/' + plen, offset: valOff, length: 5 });
  } else if (subType === 2 && rem >= 17) {
    const ip = sub.readBytes(16);
    const plen = sub.readUint8();
    children.push({ name: 'LDP IPv6 Prefix', value: plen, displayValue: bytesToIPv6(ip) + '/' + plen, offset: valOff, length: 17 });
  } else if (subType === 3 && rem >= 20) {
    // RSVP IPv4 LSP (RFC 8029 Section 3.2.3, 20 bytes).
    const endAddr = sub.readBytes(4);
    const mbz1 = sub.readUint16();
    const tunnelId = sub.readUint16();
    const extTunnelId = sub.readBytes(4);
    const senderAddr = sub.readBytes(4);
    const mbz2 = sub.readUint16();
    const lspId = sub.readUint16();
    children.push({ name: 'IPv4 Tunnel Endpoint Address', value: endAddr, displayValue: bytesToIPv4(endAddr), offset: valOff, length: 4 });
    children.push({ name: 'Must Be Zero (1)', value: mbz1, displayValue: toHex(mbz1, 4), offset: valOff + 4, length: 2 });
    children.push({ name: 'Tunnel ID', value: tunnelId, displayValue: toHex(tunnelId, 4) + ' (' + tunnelId + ')', offset: valOff + 6, length: 2 });
    children.push({ name: 'Extended Tunnel ID', value: extTunnelId, displayValue: bytesToIPv4(extTunnelId), offset: valOff + 8, length: 4 });
    children.push({ name: 'IPv4 Tunnel Sender Address', value: senderAddr, displayValue: bytesToIPv4(senderAddr), offset: valOff + 12, length: 4 });
    children.push({ name: 'Must Be Zero (2)', value: mbz2, displayValue: toHex(mbz2, 4), offset: valOff + 16, length: 2 });
    children.push({ name: 'LSP ID', value: lspId, displayValue: String(lspId) + ' (' + toHex(lspId, 4) + ')', offset: valOff + 18, length: 2 });
  } else if (subType === 4 && rem >= 56) {
    const sender = sub.readBytes(16);
    const mbz1 = sub.readUint16();
    const tunnelId = sub.readUint16();
    const extId = sub.readBytes(16);
    const endpoint = sub.readBytes(16);
    const mbz2 = sub.readUint16();
    const lspId = sub.readUint16();
    children.push({ name: 'IPv6 Tunnel Sender Address', value: sender, displayValue: bytesToIPv6(sender), offset: valOff, length: 16 });
    children.push({ name: 'Must Be Zero (1)', value: mbz1, displayValue: toHex(mbz1, 4), offset: valOff + 16, length: 2 });
    children.push({ name: 'Tunnel ID', value: tunnelId, displayValue: toHex(tunnelId, 4), offset: valOff + 18, length: 2 });
    children.push({ name: 'Extended Tunnel ID', value: extId, displayValue: bytesToIPv6(extId), offset: valOff + 20, length: 16 });
    children.push({ name: 'IPv6 Tunnel Endpoint Address', value: endpoint, displayValue: bytesToIPv6(endpoint), offset: valOff + 36, length: 16 });
    children.push({ name: 'Must Be Zero (2)', value: mbz2, displayValue: toHex(mbz2, 4), offset: valOff + 52, length: 2 });
    children.push({ name: 'LSP ID', value: lspId, displayValue: String(lspId), offset: valOff + 54, length: 2 });
  } else if (subType === 6 && rem >= 13) {
    // VPN IPv4 prefix (RFC 8029 3.2.5): RD (8) + IPv4 prefix (4) + length (1).
    const rd = sub.readBytes(8);
    const ip = sub.readBytes(4);
    const plen = sub.readUint8();
    children.push({ name: 'VPN IPv4 Prefix', value: plen, displayValue: 'RD: ' + rdDisplay(rd) + ', Prefix: ' + bytesToIPv4(ip) + '/' + plen, offset: valOff, length: 13 });
  } else if (subType === 7 && rem >= 25) {
    // VPN IPv6 prefix (RFC 8029 3.2.6): RD (8) + IPv6 prefix (16) + length (1).
    const rd = sub.readBytes(8);
    const ip = sub.readBytes(16);
    const plen = sub.readUint8();
    children.push({ name: 'VPN IPv6 Prefix', value: plen, displayValue: 'RD: ' + rdDisplay(rd) + ', Prefix: ' + bytesToIPv6(ip) + '/' + plen, offset: valOff, length: 25 });
  } else if (subType === 8 && rem >= 14) {
    // L2 VPN endpoint (RFC 8029 3.2.7): RD (8) + Sender VE ID (2) +
    // Receiver VE ID (2) + Encapsulation Type (2).
    const rd = sub.readBytes(8);
    const senderVe = sub.readUint16();
    const receiverVe = sub.readUint16();
    const encap = sub.readUint16();
    children.push({ name: 'L2 VPN Endpoint', value: senderVe, displayValue: `RD: ${rdDisplay(rd)}, Sender VE ID: ${senderVe}, Receiver VE ID: ${receiverVe}, Encapsulation: ${toHex(encap, 4)}`, offset: valOff, length: 14 });
  } else if (subType === 9 && rem >= 10) {
    // Deprecated FEC 128 (RFC 8029 Appendix A.1.1): Remote PE (4) +
    // PW ID (4) + PW Type (2). The sender's PE is inferred from the IP
    // source address of the echo request, so no sender PE field is present.
    const remotePe = sub.readBytes(4);
    const pwId = sub.readUint32();
    const pwType = sub.readUint16();
    children.push({ name: 'Remote PE Address', value: remotePe, displayValue: bytesToIPv4(remotePe), offset: valOff, length: 4 });
    children.push({ name: 'PW ID (VC ID)', value: pwId, displayValue: String(pwId), offset: valOff + 4, length: 4 });
    children.push({ name: 'PW Type (Encapsulation)', value: pwType, displayValue: toHex(pwType, 4) + ' (' + pwType + ')', offset: valOff + 8, length: 2 });
  } else if (subType === 10 && rem >= 14) {
    // FEC 128 Pseudowire - IPv4 (RFC 8029 3.2.9): Sender PE (4) + Remote PE
    // (4) + PW ID (4) + PW Type / Encapsulation (2). The trailing 2-octet MBZ
    // is the 4-byte alignment padding (handled by the caller).
    const senderPe = sub.readBytes(4);
    const remotePe = sub.readBytes(4);
    const pwId = sub.readUint32();
    const pwType = sub.readUint16();
    children.push({ name: 'Sender PE Address', value: senderPe, displayValue: bytesToIPv4(senderPe), offset: valOff, length: 4 });
    children.push({ name: 'Remote PE Address', value: remotePe, displayValue: bytesToIPv4(remotePe), offset: valOff + 4, length: 4 });
    children.push({ name: 'PW ID (VC ID)', value: pwId, displayValue: String(pwId), offset: valOff + 8, length: 4 });
    children.push({ name: 'PW Type (Encapsulation)', value: pwType, displayValue: toHex(pwType, 4) + ' (' + pwType + ')', offset: valOff + 12, length: 2 });
    if (sub.remaining >= 2) {
      const mbzOff = sub.absoluteOffset;
      const mbz = sub.readBytes(2);
      children.push({ name: 'MBZ (Must Be Zero)', value: mbz, displayValue: bytesToHex(mbz), offset: mbzOff, length: 2 });
    }
  } else if ((subType === 11 && rem >= 16) || (subType === 25 && rem >= 40)) {
    // FEC 129 Pseudowire - IPv4/IPv6 (RFC 8029 3.2.10 / 3.2.12): Sender PE,
    // Remote PE, PW Type, then AGI / SAII / TAII each as Type (1B) + Length
    // (1B) + Value.
    const isV6 = subType === 25;
    const ipLen = isV6 ? 16 : 4;
    const senderPe = sub.readBytes(ipLen);
    const remotePe = sub.readBytes(ipLen);
    const pwType = sub.readUint16();
    children.push({ name: 'Sender PE Address', value: senderPe, displayValue: isV6 ? bytesToIPv6(senderPe) : bytesToIPv4(senderPe), offset: valOff, length: ipLen });
    children.push({ name: 'Remote PE Address', value: remotePe, displayValue: isV6 ? bytesToIPv6(remotePe) : bytesToIPv4(remotePe), offset: valOff + ipLen, length: ipLen });
    children.push({ name: 'PW Type (Encapsulation)', value: pwType, displayValue: toHex(pwType, 4) + ' (' + pwType + ')', offset: valOff + ipLen * 2, length: 2 });
    const aiNames = ['AGI (Attachment Group Identifier)', 'SAII (Source Attachment ID)', 'TAII (Target Attachment ID)'];
    for (let i = 0; i < 3; i++) {
      if (sub.remaining < 2) break;
      const tOffset = sub.absoluteOffset;
      const tType = sub.readUint8();
      const tLen = sub.readUint8();
      const actual = Math.min(tLen, sub.remaining);
      const tVal = sub.readBytes(actual);
      children.push({
        name: `${aiNames[i] ?? `AI[${i}]`} (Type ${tType})`,
        value: tVal,
        displayValue: `Type ${tType}, ${actual}B: ${bytesToHex(tVal)}`,
        offset: tOffset,
        length: 2 + actual,
        isError: actual < tLen ? true : undefined,
        tags: actual < tLen ? ['Truncated'] : undefined,
      });
    }
    if (sub.remaining > 0) {
      const rest = sub.readRemaining();
      children.push({ name: 'FEC 129 (remaining)', value: rest, displayValue: bytesToHex(rest), offset: sub.absoluteOffset - rest.length, length: rest.length });
    }
  } else if ((subType === 12 || subType === 14) && rem >= 5) {
    // BGP Labeled IPv4 prefix (12) / Generic IPv4 prefix (14):
    // IPv4 prefix (4) + prefix length (1).
    const ip = sub.readBytes(4);
    const plen = sub.readUint8();
    const label = subType === 12 ? 'BGP Labeled IPv4 Prefix' : 'Generic IPv4 Prefix';
    children.push({ name: label, value: plen, displayValue: bytesToIPv4(ip) + '/' + plen, offset: valOff, length: 5 });
  } else if ((subType === 13 || subType === 15) && rem >= 17) {
    // BGP Labeled IPv6 prefix (13) / Generic IPv6 prefix (15):
    // IPv6 prefix (16) + prefix length (1).
    const ip = sub.readBytes(16);
    const plen = sub.readUint8();
    const label = subType === 13 ? 'BGP Labeled IPv6 Prefix' : 'Generic IPv6 Prefix';
    children.push({ name: label, value: plen, displayValue: bytesToIPv6(ip) + '/' + plen, offset: valOff, length: 17 });
  } else if (subType === 24 && rem >= 38) {
    // FEC 128 Pseudowire - IPv6 (RFC 8029 3.2.11): Sender PE IPv6 (16) +
    // Remote PE IPv6 (16) + PW ID (4) + PW Type (2).
    const senderPe = sub.readBytes(16);
    const remotePe = sub.readBytes(16);
    const pwId = sub.readUint32();
    const pwType = sub.readUint16();
    children.push({ name: 'Sender PE Address', value: senderPe, displayValue: bytesToIPv6(senderPe), offset: valOff, length: 16 });
    children.push({ name: 'Remote PE Address', value: remotePe, displayValue: bytesToIPv6(remotePe), offset: valOff + 16, length: 16 });
    children.push({ name: 'PW ID (VC ID)', value: pwId, displayValue: String(pwId), offset: valOff + 32, length: 4 });
    children.push({ name: 'PW Type (Encapsulation)', value: pwType, displayValue: toHex(pwType, 4) + ' (' + pwType + ')', offset: valOff + 36, length: 2 });
  } else if (subType === 16) {
    // Nil FEC (RFC 6424): label stack entries without FEC validation.
    let idx = 0;
    while (sub.remaining >= 4) {
      parseNilLabelEntry(sub, children, idx);
      idx++;
    }
    if (idx === 0 && rem > 0) {
      const rest = sub.readRemaining();
      children.push({ name: 'Nil FEC (unparsed)', value: rest, displayValue: bytesToHex(rest), offset: valOff, length: rem });
    }
  } else if ((subType === 34 || subType === 35 || subType === 36) && rem > 0) {
    const body = sub.readRemaining();
    children.push({
      name: subType === 34 ? "IGP Prefix SID" : subType === 35 ? "IGP Adjacency SID" : "IGP LAN Adjacency SID",
      value: body,
      displayValue: bytesToHex(body.subarray(0, Math.min(body.length, 16))) + (body.length > 16 ? "..." : ""),
      offset: valOff,
      length: body.length,
    });
  } else if (rem > 0) {
    const body = sub.readRemaining();
    children.push({ name: 'Sub-TLV Value', value: body, displayValue: bytesToHex(body.subarray(0, Math.min(body.length, 16))) + (body.length > 16 ? '...' : ''), offset: valOff, length: body.length });
  }
}

/** Decode the Target FEC Stack TLV (top-level type 1). */
function parseTargetFecStack(sub: PacketReader, fields: ParsedField[]): void {
  const fecNames: Record<number, string> = {
    1: 'LDP IPv4 Prefix',
    2: 'LDP IPv6 Prefix',
    3: 'RSVP IPv4 LSP',
    4: 'RSVP IPv6 LSP',
    6: 'VPN IPv4 Prefix',
    7: 'VPN IPv6 Prefix',
    8: 'L2 VPN Endpoint',
    9: 'FEC 128 Pseudowire (deprecated)',
    10: 'FEC 128 Pseudowire',
    11: 'FEC 129 Pseudowire IPv4',
    12: 'BGP Labeled IPv4 Prefix',
    13: 'BGP Labeled IPv6 Prefix',
    14: 'Generic IPv4 Prefix',
    15: 'Generic IPv6 Prefix',
    16: 'Nil FEC',
    24: 'FEC 128 Pseudowire IPv6',
    25: 'FEC 129 Pseudowire IPv6',
    34: 'IGP Prefix SID',
    35: 'IGP Adjacency SID',
    36: 'IGP LAN Adjacency SID',
  };
  let idx = 0;
  while (sub.remaining >= 4) {
    const stStart = sub.absoluteOffset;
    const subType = sub.readUint16();
    const subLen = sub.readUint16();
    if (subLen > sub.remaining) {
      fields.push({
        name: "Malformed FEC Sub-TLV",
        value: subType,
        displayValue: "Type " + subType + ", length " + subLen + " exceeds remaining " + sub.remaining + " bytes",
        offset: stStart,
        length: sub.remaining + 4,
        isError: true,
        tags: ["Malformed"],
      });
      break;
    }
    const body = sub.createSubReader(subLen);
    const children: ParsedField[] = [
      { name: 'Sub-TLV Type', value: subType, displayValue: String(subType), offset: stStart, length: 2 },
      { name: 'Sub-TLV Length', value: subLen, displayValue: subLen + ' bytes', offset: stStart + 2, length: 2 },
    ];
    parseFecBody(body, subType, children);
    fields.push({
      name: "Target FEC Sub-TLV: " + (fecNames[subType] ?? "Type " + subType) + " #" + (idx + 1),
      value: subType,
      displayValue: (4 + subLen) + " bytes",
      offset: stStart,
      length: 4 + subLen,
      children,
    });
    const pad = pad4(subLen);
    if (pad > 0 && sub.remaining >= pad) {
      const padOffset = sub.absoluteOffset;
      const padBytes = sub.readBytes(pad);
      fields.push({
        // FEC 128 (new) carries its trailing 2-octet MBZ in the 4-byte
        // alignment padding when the Length field is 14 (Huawei doc example).
        name: subType === 10 ? "MBZ (Must Be Zero)" : "Sub-TLV Alignment Padding",
        value: subType === 10 ? padBytes : pad,
        displayValue: subType === 10 ? bytesToHex(padBytes) + " (MBZ padding)" : pad + " bytes to the 4-byte boundary (RFC 8029)",
        offset: padOffset,
        length: pad,
      });
    }
    idx++;
  }
}

/**
 * MPLS Echo parser. Registered as `mpls-ping` (UDP port 3503).
 */
export function parseMplsPing(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 32) return null;
  const startOffset = reader.absoluteOffset;
  const fields: ParsedField[] = [];

  // Version Number (2B) + Global Flags (2B) per RFC 8029 Section 3.
  const verOffset = reader.absoluteOffset;
  const version = reader.readUint16();
  const gFlagsOffset = reader.absoluteOffset;
  const globalFlags = reader.readUint16();
  fields.push({
    name: "Version",
    value: version,
    displayValue: String(version) + " (RFC 8029)",
    offset: verOffset,
    length: 2,
  });
  fields.push({
    name: "Global Flags",
    value: globalFlags,
    displayValue: toHex(globalFlags, 4) + ' (Validate FEC Stack: ' + ((globalFlags & 0x0001) !== 0 ? 1 : 0) + ')',
    offset: gFlagsOffset,
    length: 2,
    children: [
        {
          name: 'Validate FEC Stack',
          value: globalFlags & 0x0001,
          displayValue: (globalFlags & 0x0001) !== 0 ? '1 (validate)' : '0 (do not validate)',
          offset: gFlagsOffset,
          length: 2,
          bitOffset: 15,
          bitLength: 1,
        },
        {
          name: 'Reserved',
          value: globalFlags & 0xfffe,
          displayValue: toHex(globalFlags & 0xfffe, 4),
          offset: gFlagsOffset,
          length: 2,
          bitOffset: 0,
          bitLength: 15,
        },
      ],
  });

  // Message Type (1B) / Reply Mode (1B).
  const msgTypeOffset = reader.absoluteOffset;
  const msgType = reader.readUint8();
  const msgTypeName = MPLS_ECHO_MSG_TYPES[msgType] ?? "Unknown Type " + msgType;
  fields.push({
    name: "Message Type",
    value: msgType,
    displayValue: msgType + " (" + msgTypeName + ")",
    offset: msgTypeOffset,
    length: 1,
  });
  const replyModeOffset = reader.absoluteOffset;
  const replyMode = reader.readUint8();
  const replyModeName = MPLS_ECHO_REPLY_MODES[replyMode] ?? "Unknown Mode " + replyMode;
  fields.push({
    name: "Reply Mode",
    value: replyMode,
    displayValue: replyMode + " (" + replyModeName + ")",
    offset: replyModeOffset,
    length: 1,
  });

  // Return Code (1B) / Return Subcode (1B).
  const retCodeOffset = reader.absoluteOffset;
  const retCode = reader.readUint8();
  const retCodeName = MPLS_ECHO_RETURN_CODES[retCode] ?? "Unknown Code " + retCode;
  fields.push({
    name: "Return Code",
    value: retCode,
    displayValue: retCode + " (" + retCodeName + ")",
    offset: retCodeOffset,
    length: 1,
  });
  const retSubOffset = reader.absoluteOffset;
  const retSubcode = reader.readUint8();
  fields.push({
    name: "Return Subcode",
    value: retSubcode,
    displayValue: String(retSubcode) + (retSubcode > 0 ? " (stack-depth)" : ""),
    offset: retSubOffset,
    length: 1,
  });

  // Sender's Handle (4B) / Sequence Number (4B).
  const handleOffset = reader.absoluteOffset;
  const handle = reader.readUint32();
  fields.push({
    name: "Sender's Handle",
    value: handle,
    displayValue: toHex(handle, 8),
    offset: handleOffset,
    length: 4,
  });
  const seqOffset = reader.absoluteOffset;
  const seq = reader.readUint32();
  fields.push({
    name: "Sequence Number",
    value: seq,
    displayValue: String(seq),
    offset: seqOffset,
    length: 4,
  });

  // Timestamps (8B each, NTP format).
  const tsSentOffset = reader.absoluteOffset;
  const tsSent = reader.readBytes(8);
  fields.push({
    name: "Timestamp Sent",
    value: tsSent,
    displayValue: bytesToNtpTime(tsSent),
    offset: tsSentOffset,
    length: 8,
  });
  const tsRecvOffset = reader.absoluteOffset;
  const tsRecv = reader.readBytes(8);
  fields.push({
    name: "Timestamp Received",
    value: tsRecv,
    displayValue: bytesToNtpTime(tsRecv),
    offset: tsRecvOffset,
    length: 8,
  });

  // Top-level TLVs: Type 2B + Length 2B + value, padded to 4 bytes.
  let tlvCount = 0;
  while (reader.remaining >= 4) {
    const tlvStart = reader.absoluteOffset;
    const tlvType = reader.readUint16();
    const tlvLen = reader.readUint16();
    if (tlvLen > reader.remaining) {
      fields.push({
        name: "Malformed Echo TLV",
        value: tlvType,
        displayValue: "Type " + tlvType + ", length " + tlvLen + " exceeds remaining " + reader.remaining + " bytes",
        offset: tlvStart,
        length: reader.remaining + 4,
        isError: true,
        tags: ["Malformed"],
      });
      break;
    }
    const body = reader.createSubReader(tlvLen);
    const tlvName = MPLS_ECHO_TLV_NAMES[tlvType] ?? "TLV Type " + tlvType;
    const children: ParsedField[] = [
      { name: 'TLV Type', value: tlvType, displayValue: String(tlvType), offset: tlvStart, length: 2 },
      { name: 'TLV Length', value: tlvLen, displayValue: tlvLen + ' bytes', offset: tlvStart + 2, length: 2 },
    ];
    if (tlvType === 1) {
      parseTargetFecStack(body, children);
    } else if (tlvType === 2) {
      parseDsmap(body, children);
    } else if (tlvType === 20) {
      parseDdmap(body, children);
    } else if (tlvType === 3) {
      if (body.remaining >= 1) {
        const padTypeOffset = body.absoluteOffset;
        const padType = body.readUint8();
        const padNames: Record<number, string> = { 0: "Reserved", 1: "Drop Pad TLV from reply", 2: "Copy Pad TLV to reply" };
        children.push({
          name: "Pad Type",
          value: padType,
          displayValue: (padNames[padType] ?? toHex(padType, 2)) + " (" + padType + ")",
          offset: padTypeOffset,
          length: 1,
        });
      }
      if (body.remaining > 0) {
        const rest = body.readRemaining();
        children.push({ name: "Pad Data", value: rest, displayValue: bytesToHex(rest), offset: body.absoluteOffset - rest.length, length: rest.length });
      }
    } else if (tlvType === 7) {
      // Interface and Label Stack: Address Type 1B + MBZ 3B, IP address,
      // interface address, then 4-byte MPLS label stack entries.
      if (body.remaining >= 4) {
        const atOffset = body.absoluteOffset;
        const addrType = body.readUint8();
        body.readUint24();
        const addrNames: Record<number, string> = {
          0: "Reserved", 1: "IPv4 Numbered", 2: "IPv4 Unnumbered", 3: "IPv6 Numbered", 4: "IPv6 Unnumbered",
        };
        children.push({
          name: "Address Type",
          value: addrType,
          displayValue: (addrNames[addrType] ?? "Type " + addrType) + " (" + addrType + ")",
          offset: atOffset,
          length: 1,
        });
        const addrLen = addrType === 3 || addrType === 4 ? 16 : 4;
        if (body.remaining >= addrLen) {
          const ipOff = body.absoluteOffset;
          const ipAddr = body.readBytes(addrLen);
          children.push({
            name: "IP Address",
            value: ipAddr,
            displayValue: addrLen === 16 ? bytesToIPv6(ipAddr) : bytesToIPv4(ipAddr),
            offset: ipOff,
            length: addrLen,
          });
        }
        const ifLen = addrType === 3 ? 16 : 4;
        if (body.remaining >= ifLen) {
          const ifOff = body.absoluteOffset;
          const ifAddr = body.readBytes(ifLen);
          children.push({
            name: "Interface Address",
            value: ifAddr,
            displayValue: ifLen === 16 ? bytesToIPv6(ifAddr) : bytesToIPv4(ifAddr),
            offset: ifOff,
            length: ifLen,
          });
        }
        let idx = 0;
        while (body.remaining >= 4) {
          parseMplsLabelEntry(body, children, idx);
          idx++;
        }
      }
    } else if (tlvType === 9) {
      // Errored TLVs: echo the TLVs that were not understood.
      while (body.remaining >= 4) {
        const stStart = body.absoluteOffset;
        const stType = body.readUint16();
        const stLen = body.readUint16();
        if (stLen > body.remaining) break;
        const stBody = body.createSubReader(stLen);
        const stVal = stBody.readBytes(Math.min(stLen, 16));
        children.push({
          name: "Errored TLV (Type " + stType + ")",
          value: stType,
          displayValue: (4 + stLen) + " bytes: " + bytesToHex(stVal) + (stLen > 16 ? "..." : ""),
          offset: stStart,
          length: 4 + stLen,
        });
        const pad = pad4(stLen);
        if (pad > 0 && body.remaining >= pad) body.skip(pad);
      }
    } else if (tlvType === 10) {
      if (body.remaining >= 1) {
        const tosOffset = body.absoluteOffset;
        const tos = body.readUint8();
        children.push({
          name: "Reply-TOS Byte",
          value: tos,
          displayValue: toHex(tos, 2),
          offset: tosOffset,
          length: 1,
        });
      }
      if (body.remaining > 0) {
        const rest = body.readRemaining();
        children.push({ name: "Must Be Zero", value: rest, displayValue: bytesToHex(rest), offset: body.absoluteOffset - rest.length, length: rest.length });
      }
    } else if (tlvType === 16) {
      const srcOff = body.absoluteOffset;
      const srcBytes = body.readBytes(Math.min(body.remaining, body.remaining >= 16 ? 16 : 4));
      children.push({
        name: "Source Address",
        value: srcBytes,
        displayValue: srcBytes.length === 16 ? bytesToIPv6(srcBytes) : bytesToIPv4(srcBytes),
        offset: srcOff,
        length: srcBytes.length,
      });
    } else if (tlvType === 5) {
      // Vendor Enterprise Number TLV (RFC 8029 3.6): Length is always 4; the
      // value is the IANA Private Enterprise Number in network order.
      if (body.remaining >= 4) {
        const entOff = body.absoluteOffset;
        const enterprise = body.readUint32();
        const entNames: Record<number, string> = { 9: 'Cisco', 2011: 'Huawei', 2636: 'Juniper', 6527: 'Nokia' };
        children.push({
          name: 'Enterprise Number',
          value: enterprise,
          displayValue: `${enterprise}${entNames[enterprise] ? ' (' + entNames[enterprise] + ')' : ''} (${toHex(enterprise, 8)})`,
          offset: entOff,
          length: 4,
        });
      }
      if (body.remaining > 0) {
        const rest = body.readRemaining();
        children.push({ name: 'Vendor Data', value: rest, displayValue: bytesToHex(rest), offset: body.absoluteOffset - rest.length, length: rest.length });
      }
    } else if (tlvType >= 64512) {
      // Vendor Private TLV (64512-65535): 4-octet Vendor Enterprise Number
      // (Wireshark displays it as "Vendor Id") followed by opaque vendor data.
      if (body.remaining >= 4) {
        const entOff = body.absoluteOffset;
        const enterprise = body.readUint32();
        const entNames: Record<number, string> = { 9: 'Cisco', 2011: 'Huawei', 2636: 'Juniper', 6527: 'Nokia' };
        children.push({
          name: 'Vendor Id (Enterprise Number)',
          value: enterprise,
          displayValue: `${enterprise}${entNames[enterprise] ? ' (' + entNames[enterprise] + ')' : ''} (${toHex(enterprise, 8)})`,
          offset: entOff,
          length: 4,
        });
      }
      if (body.remaining > 0) {
        const rest = body.readRemaining();
        children.push({ name: 'Vendor Private Value', value: rest, displayValue: bytesToHex(rest.subarray(0, Math.min(rest.length, 32))) + (rest.length > 32 ? '...' : ''), offset: body.absoluteOffset - rest.length, length: rest.length });
      }
    } else {
      if (body.remaining > 0) {
        const rest = body.readRemaining();
        children.push({ name: "TLV Value", value: rest, displayValue: bytesToHex(rest.subarray(0, Math.min(rest.length, 24))) + (rest.length > 24 ? "..." : ""), offset: body.absoluteOffset - rest.length, length: rest.length });
      }
    }
    fields.push({
      name: "Echo TLV: " + tlvName + " #" + (tlvCount + 1),
      value: tlvType,
      displayValue: (4 + tlvLen) + " bytes",
      offset: tlvStart,
      length: 4 + tlvLen,
      children,
    });
    const pad = pad4(tlvLen);
    if (pad > 0 && reader.remaining >= pad) {
      const padOffset = reader.absoluteOffset;
      reader.skip(pad);
      fields.push({
        name: "TLV Alignment Padding",
        value: pad,
        displayValue: pad + " bytes to the 4-byte boundary (RFC 8029)",
        offset: padOffset,
        length: pad,
      });
    }
    tlvCount++;
  }

  const headerLength = reader.absoluteOffset - startOffset;
  const transportNote = context.dstPort === 3503 || context.srcPort === 3503 ? " (UDP/3503 LSP Ping)" : "";
  const summary = "MPLS Echo (" + msgTypeName.split(" ")[0] + "), Seq: " + seq + ", Handle: " + toHex(handle, 8) + ", Return Code: " + retCode + ", TLVs: " + tlvCount + transportNote;
  return {
    id: "layer_mpls_ping_" + startOffset,
    // FIX: match docFallback.ts and parsers_phase3.test.ts naming.
    protocol: 'MPLS LSP Ping',
    layerCategory: 'MPLS',
    summary,
    headerLength,
    offset: startOffset,
    length: headerLength,
    fields,
    payload: null,
    docKey: "cd_feature_mpls-packet-ping",
    color: '#818cf8',
    truncated: reader.truncated ? true : undefined,
    warnings: reader.truncated ? ["MPLS echo message truncated"] : undefined,
  };
}

// Register the MPLS Echo parser (UDP 3503 -> 'mpls-ping').
registry.register('mpls-ping', parseMplsPing, ['mpls-echo', 'lsp-ping', 'mpls-lsp-ping', 'rfc8029']);
registry.registerUdpPort(3503, 'mpls-ping');
