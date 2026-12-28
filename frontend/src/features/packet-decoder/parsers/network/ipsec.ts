// frontend/src/features/packet-decoder/parsers/network/ipsec.ts
// IPSec parsers: AH (RFC 4302), ESP (RFC 4303) and IKE/ISAKMP (RFC 2409 / RFC 7296)
// including RFC 3948 NAT-T handling (keepalive, non-ESP marker, encapsulated ESP),
// IKEv1 vs IKEv2 flag semantics and full core payload-body decoding.
import type { ParsedLayer, ParseContext, ParsedField, ProtocolRef } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, bytesToIPv4, bytesToIPv6, bytesToString, toHex } from '../../engine/utils';
import { IP_PROTOCOLS } from './ipv4';

type NextRef = ProtocolRef | string | null;

const IKE_EXCHANGE_TYPES: Record<number, string> = {
  1: 'Base',
  2: 'Identity Protection (Main Mode)',
  3: 'Authentication Only',
  4: 'Aggressive Mode',
  5: 'Informational',
  6: 'Transaction',
  32: 'Quick Mode',
  33: 'New Group Mode',
  34: 'IKE_SA_INIT',
  35: 'IKE_AUTH',
  36: 'CREATE_CHILD_SA',
  37: 'INFORMATIONAL',
  38: 'IKE_SESSION_RESUME',
};

const IKE_PAYLOAD_TYPES: Record<number, string> = {
  0: 'NONE',
  1: 'Security Association (SA v1)',
  2: 'Proposal (v1)',
  3: 'Transform (v1)',
  4: 'Key Exchange (KE v1)',
  5: 'Identification (ID v1)',
  6: 'Certificate (CERT v1)',
  7: 'Certificate Request (CR v1)',
  8: 'Hash (HASH v1)',
  9: 'Signature (SIG v1)',
  10: 'Nonce (NONCE v1)',
  11: 'Notification (N v1)',
  12: 'Delete (D v1)',
  13: 'Vendor ID (V v1)',
  33: 'Security Association (SAi/SAr v2)',
  34: 'Key Exchange (KE v2)',
  35: 'Identification Initiator (IDi v2)',
  36: 'Identification Responder (IDr v2)',
  37: 'Certificate (CERT v2)',
  38: 'Certificate Request (CR v2)',
  39: 'Authentication (AUTH v2)',
  40: 'Nonce (Ni/Nr v2)',
  41: 'Notification (N v2)',
  42: 'Delete (D v2)',
  43: 'Vendor ID (V v2)',
  44: 'Traffic Selector Initiator (TSi v2)',
  45: 'Traffic Selector Responder (TSr v2)',
  46: 'Encrypted and Authenticated (SK v2)',
  47: 'Configuration (CP v2)',
  48: 'Extensible Authentication (EAP v2)',
};

const IKE_ID_TYPES: Record<number, string> = {
  1: 'ID_IPV4_ADDR',
  2: 'ID_FQDN',
  3: 'ID_USER_FQDN (RFC822)',
  4: 'ID_IPV4_ADDR_SUBNET',
  5: 'ID_IPV6_ADDR',
  6: 'ID_IPV6_ADDR_SUBNET',
  7: 'ID_IPV4_ADDR_RANGE',
  8: 'ID_IPV6_ADDR_RANGE',
  9: 'ID_DER_ASN1_DN',
  10: 'ID_DER_ASN1_GN',
  11: 'ID_KEY_ID',
};

/** RFC 2409 / RFC 2367 IKEv1 SA attribute names. */
const IKE_V1_ATTR_NAMES: Record<number, string> = {
  1: 'Encryption Algorithm',
  2: 'Hash Algorithm',
  3: 'Authentication Method',
  4: 'Group Description',
  5: 'Group Type',
  6: 'Group Prime/Irreducible Polynomial',
  7: 'Group Generator One',
  8: 'Group Generator Two',
  9: 'Group Curve A',
  10: 'Group Curve B',
  11: 'Life Type',
  12: 'Life Duration',
  13: 'Group Order',
};

const IKE_V1_ENCR_NAMES: Record<number, string> = {
  1: 'DES-CBC',
  2: 'IDEA-CBC',
  3: 'Blowfish-CBC',
  4: 'RC5-R16-B64-CBC',
  5: '3DES-CBC',
  6: 'CAST-CBC',
  7: 'AES-CBC',
  8: 'AES-CBC (192-bit key)',
  9: 'AES-CBC (256-bit key)',
};

const IKE_V1_HASH_NAMES: Record<number, string> = {
  1: 'HMAC-MD5 (MD5)',
  2: 'HMAC-SHA1 (SHA1)',
  3: 'HMAC-TIGER (TIGER)',
  4: 'HMAC-SHA2-256 (SHA2-256)',
  5: 'HMAC-SHA2-384 (SHA2-384)',
  6: 'HMAC-SHA2-512 (SHA2-512)',
};

const IKE_V1_AUTH_METHODS: Record<number, string> = {
  1: 'Pre-Shared Key (PSK)',
  2: 'RSA Digital Signature',
  3: 'DSS Digital Signature',
  4: 'RSA Encryption',
  5: 'Revised RSA Encryption',
  6: 'ElGamal Encryption',
  7: 'Revised ElGamal Encryption',
  8: 'ECDSA Signature',
};

const IKE_V1_GROUP_DESC: Record<number, string> = {
  1: 'Default 768-bit MODP group',
  2: 'Default 1024-bit MODP group',
};

const IKE_AUTH_METHODS: Record<number, string> = {
  1: 'RSA Digital Signature',
  2: 'Shared Key Message Integrity Code (PSK)',
  3: 'DSS Digital Signature',
  9: 'ECDSA-256 (P-256)',
  10: 'ECDSA-384 (P-384)',
  11: 'ECDSA-521 (P-521)',
  14: 'Digital Signature (RFC 7427)',
};

const IKE_NOTIFY_TYPES: Record<number, string> = {
  1: 'UNSUPPORTED_CRITICAL_PAYLOAD',
  4: 'INVALID_IKE_SPI',
  7: 'INVALID_MAJOR_VERSION',
  11: 'INVALID_SYNTAX',
  14: 'NO_PROPOSAL_CHOSEN',
  17: 'INVALID_KE_PAYLOAD',
  24: 'AUTHENTICATION_FAILED',
  29: 'SINGLE_PAIR_REQUIRED',
  34: 'NO_ADDITIONAL_SAS',
  35: 'INITIAL_CONTACT',
  36: 'SET_WINDOW_SIZE',
  40: 'COOKIE',
  8192: 'NAT_DETECTION_SOURCE_IP',
  8193: 'NAT_DETECTION_DESTINATION_IP',
  8194: 'COOKIE',
  16384: 'USE_TRANSPORT_MODE',
  16385: 'HTTP_CERT_LOOKUP_SUPPORTED',
  16386: 'REKEY_SA',
  16387: 'ESP_TFC_PADDING_NOT_SUPPORTED',
  16388: 'NON_FIRST_FRAGMENTS_ALSO',
  16389: 'MOBIKE_SUPPORTED',
  16391: 'IPCOMP_SUPPORTED',
  24576: 'NAT_DETECTION_SOURCE_IP (IKEv1)',
  24577: 'NAT_DETECTION_DESTINATION_IP (IKEv1)',
  24578: 'NAT-OA (IKEv1 Original Address)',
  36136: 'R_U_THERE (IKEv1 DPD)',
  36137: 'R_U_THERE_ACK (IKEv1 DPD)',
};

const IKE_DH_GROUPS: Record<number, string> = {
  1: 'MODP 768-bit',
  2: 'MODP 1024-bit',
  5: 'MODP 1536-bit',
  14: 'MODP 2048-bit',
  15: 'MODP 3072-bit',
  16: 'MODP 4096-bit',
  17: 'MODP 6144-bit',
  18: 'MODP 8192-bit',
  19: 'ECP 256-bit',
  20: 'ECP 384-bit',
  21: 'ECP 521-bit',
  25: 'ECP Curve25519',
};

const IKE_TRANSFORM_TYPES: Record<number, string> = {
  1: 'ENCR (Encryption Algorithm)',
  2: 'PRF (Pseudo-Random Function)',
  3: 'INTEG (Integrity Algorithm)',
  4: 'DH (Diffie-Hellman Group)',
  5: 'ESN (Extended Sequence Numbers)',
};

const IKE_ALG_NAMES: Record<number, string> = {
  1: 'DES-CBC',
  2: '3DES-CBC',
  3: 'RC5-CBC',
  4: 'AES-CBC',
  7: 'AES-GCM (8B ICV)',
  8: 'AES-GCM (12B ICV)',
  12: 'AES-GCM (16B ICV)',
  13: 'AES-CCM (8B ICV)',
  23: 'AES-GMAC',
};

const IKE_HASH_NAMES: Record<number, string> = {
  1: 'HMAC-MD5',
  2: 'HMAC-SHA1',
  3: 'HMAC-SHA2-256',
  4: 'HMAC-SHA2-384',
  5: 'HMAC-SHA2-512',
};

const IKE_CFG_ATTRS: Record<number, string> = {
  1: 'INTERNAL_IP4_ADDRESS',
  2: 'INTERNAL_IP4_NETMASK',
  3: 'INTERNAL_IP4_DNS',
  4: 'INTERNAL_IP4_NBNS',
  5: 'INTERNAL_IP4_DHCP',
  7: 'INTERNAL_IP6_ADDRESS',
  8: 'INTERNAL_IP6_DNS',
  10: 'INTERNAL_IP4_SUBNET',
  12: 'APPLICATION_VERSION',
  13: 'INTERNAL_IP6_SUBNET',
};

function payloadName(t: number): string {
  return IKE_PAYLOAD_TYPES[t] ?? `Payload ${t}`;
}

/** Decode one IKEv1 attribute TLV (bit15 of the attribute word = fixed value). */
function parseV1Attribute(body: PacketReader, offset: number): ParsedField {
  const attrWord = body.readUint16();
  const isValue = (attrWord & 0x8000) !== 0;
  const attrType = attrWord & 0x7fff;
  const attrTypeName = IKE_V1_ATTR_NAMES[attrType];
  const lookupV1Value = (type: number, val: number): string => {
    switch (type) {
      case 1:
        return IKE_V1_ENCR_NAMES[val] ?? `${val}`;
      case 2:
        return IKE_V1_HASH_NAMES[val] ?? `${val}`;
      case 3:
        return IKE_V1_AUTH_METHODS[val] ?? `${val}`;
      case 4:
        return IKE_V1_GROUP_DESC[val] ?? IKE_DH_GROUPS[val] ?? `${val}`;
      case 11:
        return val === 1 ? 'Seconds' : val === 2 ? 'Kilobytes' : `${val}`;
      default:
        return `${val}`;
    }
  };
  if (isValue) {
    const val = body.readUint16();
    const valueName = lookupV1Value(attrType, val);
    return {
      name: `Attribute ${attrType}`,
      value: val,
      displayValue: `type ${attrType}${attrTypeName ? ` (${attrTypeName})` : ''}, fixed value ${val} (${valueName})`,
      offset,
      length: 4,
    };
  }
  const len = body.readUint16();
  const data = body.createSubReader(len).readRemaining();
  return {
    name: `Attribute ${attrType}`,
    value: bytesToHex(data),
    displayValue: `type ${attrType}, ${data.length} bytes`,
    offset,
    length: 4 + data.length,
  };
}

/** Decode one IKEv2 transform attribute TLV (bit15 = fixed value). */
function parseV2Attribute(body: PacketReader, offset: number): ParsedField {
  const attr = body.readUint16();
  if ((attr & 0x8000) !== 0) {
    const val = body.readUint16();
    return {
      name: 'Transform Attribute (fixed value)',
      value: val,
      displayValue: `type ${attr & 0x7fff}, value ${val}`,
      offset,
      length: 4,
    };
  }
  const len = body.readUint16();
  const data = body.createSubReader(len).readRemaining();
  return {
    name: 'Transform Attribute (variable)',
    value: bytesToHex(data),
    displayValue: `type ${attr & 0x7fff}, ${data.length} bytes`,
    offset,
    length: 4 + data.length,
  };
}

/** Decode IKEv2 proposals + transforms (inside a v2 SA payload body). */
function decodeV2Proposals(children: ParsedField[], body: PacketReader, base: number): void {
  let guard = 0;
  while (body.remaining >= 8 && guard++ < 64) {
    const propStart = base + (body.length - body.remaining);
    body.readUint8(); // last substructure
    body.readUint8(); // reserved
    const propLen = body.readUint16();
    if (propLen < 8) break;
    const prop = body.createSubReader(propLen - 4);
    const propOffset = propStart + 4;
    const propNum = prop.readUint8();
    const protocolId = prop.readUint8();
    const spiSize = prop.readUint8();
    const transformCount = prop.readUint8();
    const spiData = prop.createSubReader(spiSize).readRemaining();
    const transformChildren: ParsedField[] = [];
    let tGuard = 0;
    while (prop.remaining >= 8 && tGuard++ < 128) {
      const tOffset = prop.absoluteOffset; // captured BEFORE reads: no double-counted header bytes on truncation
      prop.readUint8(); // last substructure
      prop.readUint8(); // reserved
      const tLen = prop.readUint16();
      if (tLen < 8) break;
      const transform = prop.createSubReader(tLen - 4);
      const transformType = transform.readUint8();
      const reserved = transform.readUint8();
      const transformId = transform.readUint16();
      const typeName = IKE_TRANSFORM_TYPES[transformType] ?? `Type ${transformType}`;
      const attrChildren: ParsedField[] = [];
      let aGuard = 0;
      while (transform.remaining >= 4 && aGuard++ < 16) {
        const aOff = transform.absoluteOffset; // captured BEFORE reads: no double-counted header bytes
        attrChildren.push(parseV2Attribute(transform, aOff));
      }
      const idName = transformType === 4 ? (IKE_DH_GROUPS[transformId] ?? `${transformId}`) : transformType === 1 ? (IKE_ALG_NAMES[transformId] ?? `${transformId}`) : transformType === 2 || transformType === 3 ? (IKE_HASH_NAMES[transformId] ?? `${transformId}`) : `${transformId}`;
      transformChildren.push({
        name: `Transform: ${typeName}`,
        value: transformId,
        displayValue: `${typeName}: ${idName} (Transform ID ${transformId})${reserved !== 0 ? `, Reserved=${reserved}` : ''}`,
        offset: tOffset,
        length: tLen,
        children: attrChildren.length > 0 ? attrChildren : undefined,
      });
    }
    const protoName = protocolId === 1 ? 'IKE' : protocolId === 3 ? 'ESP' : protocolId === 4 ? 'AH' : `${protocolId}`;
    children.push({
      name: `Proposal #${propNum} (Protocol ${protoName})`,
      value: transformCount,
      displayValue: `Proposal #${propNum}, Protocol ${protoName}, ${transformCount} transform(s), SPI ${spiSize > 0 ? bytesToHex(spiData) : '(none)'}`,
      offset: propOffset,
      length: prop.length,
      children: transformChildren.length > 0 ? transformChildren : undefined,
    });
  }
}

/** Decode IKEv1 proposals + transforms (inside a v1 SA payload body). */
function decodeV1Proposals(children: ParsedField[], body: PacketReader, base: number): void {
  if (body.remaining >= 8) {
    const doiOffset = base;
    const doi = body.readUint32();
    const situation = body.readUint32();
    children.push(
      { name: 'DOI', value: doi, displayValue: doi === 1 ? 'IPsec DOI (1)' : `${doi}`, offset: doiOffset, length: 4 },
      { name: 'Situation', value: situation, displayValue: toHex(situation, 8), offset: doiOffset + 4, length: 4 },
    );
  }
  let guard = 0;
  while (body.remaining >= 8 && guard++ < 64) {
    const propOffset = base + (body.length - body.remaining);
    body.readUint8(); // next proposal
    body.readUint8(); // reserved
    const propLen = body.readUint16();
    if (propLen < 8) break;
    const prop = body.createSubReader(propLen - 4);
    const proposalNo = prop.readUint8();
    const protocolId = prop.readUint8();
    const spiSize = prop.readUint8();
    const transformCount = prop.readUint8();
    prop.createSubReader(spiSize).readRemaining(); // SPI
    const transformChildren: ParsedField[] = [];
    let tGuard = 0;
    while (prop.remaining >= 8 && tGuard++ < 128) {
      // RFC 2408 Section 3.3: a v1 Transform payload is a 4-byte generic
      // header (Next Payload / Reserved / Payload Length) followed by
      // Transform # (1B) + Transform ID (1B) + Reserved2 (2B) + Attributes.
      const tOffset = prop.absoluteOffset; // captured BEFORE reads: no double-counted header bytes on truncation
      prop.readUint8(); // Next Payload
      prop.readUint8(); // Reserved
      const tLen = prop.readUint16(); // Payload Length (covers the 8B fixed part + attributes)
      if (tLen < 8) break;
      const transformNo = prop.readUint8();
      const transformId = prop.readUint8();
      prop.readUint16(); // Reserved2
      const transform = prop.createSubReader(tLen - 8);
      const attrChildren: ParsedField[] = [];
      let aGuard = 0;
      while (transform.remaining >= 4 && aGuard++ < 32) {
        const aOff = transform.absoluteOffset; // captured BEFORE reads: no double-counted header bytes
        attrChildren.push(parseV1Attribute(transform, aOff));
      }
      transformChildren.push({
        name: `Transform #${transformNo}`,
        value: transformId,
        displayValue: `Transform #${transformNo}, ID ${transformId}`,
        offset: tOffset,
        length: 8 + transform.length,
        children: attrChildren.length > 0 ? attrChildren : undefined,
      });
    }
    const protoName = protocolId === 1 ? 'ISAKMP' : protocolId === 3 ? 'ESP' : protocolId === 4 ? 'AH' : `${protocolId}`;
    children.push({
      name: `Proposal #${proposalNo} (Protocol ${protoName})`,
      value: transformCount,
      displayValue: `Proposal #${proposalNo}, ${transformCount} transform(s)`,
      offset: propOffset,
      // Proposal covers its own 4-byte generic header plus the remaining body.
      length: 4 + prop.length,
      children: transformChildren.length > 0 ? transformChildren : undefined,
    });
  }
}

/** Decode the body of one IKE payload into structured child fields. */
function decodePayloadBody(type: number, body: PacketReader, start: number): ParsedField[] {
  const children: ParsedField[] = [];
  const off = (d: number): number => start + 4 + d;
  if (type === 1) { // SA v1
    decodeV1Proposals(children, body, start + 4);
  } else if (type === 33) { // SA v2
    decodeV2Proposals(children, body, start + 4);
  } else if (type === 4 || type === 34) { // KE
    if (body.remaining >= 4) {
      const dh = body.readUint16();
      const reserved = body.readUint16();
      const keData = body.createSubReader(body.remaining).readRemaining();
      children.push(
        { name: 'DH Group', value: dh, displayValue: `${IKE_DH_GROUPS[dh] ?? dh} (#${dh})`, offset: off(0), length: 2 },
        { name: 'Reserved', value: reserved, displayValue: toHex(reserved, 4), offset: off(2), length: 2 },
        { name: 'Key Exchange Data', value: bytesToHex(keData), displayValue: `${keData.length} bytes`, offset: off(4), length: keData.length },
      );
    }
  } else if (type === 5 || type === 35 || type === 36) { // ID / IDi / IDr
    if (body.remaining >= 4) {
      const idType = body.readUint8();
      body.readUint8(); // reserved / protocol id
      body.readUint16(); // port
      const idData = body.createSubReader(body.remaining).readRemaining();
      const idChildren: ParsedField[] = [];
      let display = `${idData.length} bytes`;
      if (idType === 1 && idData.length >= 4) display = bytesToIPv4(idData.subarray(0, 4));
      else if (idType === 5 && idData.length >= 16) display = bytesToIPv6(idData.subarray(0, 16));
      else if (idType === 2 || idType === 3) display = bytesToString(idData);
      else if (idType === 4 && idData.length >= 8) {
        // ID_IPV4_ADDR_SUBNET: 4-byte IPv4 address + 4-byte subnet mask.
        const addr = bytesToIPv4(idData.subarray(0, 4));
        const mask = bytesToIPv4(idData.subarray(4, 8));
        display = `${addr} / ${mask}`;
        idChildren.push(
          { name: 'Address', value: addr, displayValue: addr, offset: off(4), length: 4 },
          { name: 'Subnet Mask', value: mask, displayValue: mask, offset: off(8), length: 4 },
        );
      } else if (idType === 6 && idData.length >= 32) {
        // ID_IPV6_ADDR_SUBNET: 16-byte IPv6 address + 16-byte subnet mask.
        const addr = bytesToIPv6(idData.subarray(0, 16));
        const mask = bytesToIPv6(idData.subarray(16, 32));
        display = `${addr} / ${mask}`;
        idChildren.push(
          { name: 'Address', value: addr, displayValue: addr, offset: off(4), length: 16 },
          { name: 'Subnet Mask', value: mask, displayValue: mask, offset: off(20), length: 16 },
        );
      } else if (idData.length > 0) {
        display = bytesToHex(idData);
      }
      children.push(
        { name: 'ID Type', value: idType, displayValue: `${IKE_ID_TYPES[idType] ?? idType} (${idType})`, offset: off(0), length: 1 },
        { name: 'Identity Data', value: display, displayValue: display, offset: off(4), length: idData.length, children: idChildren.length > 0 ? idChildren : undefined },
      );
    }
  } else if (type === 39) { // AUTH
    if (body.remaining >= 4) {
      const method = body.readUint8();
      body.readUint24(); // reserved
      const authData = body.createSubReader(body.remaining).readRemaining();
      children.push(
        { name: 'Auth Method', value: method, displayValue: `${IKE_AUTH_METHODS[method] ?? method} (${method})`, offset: off(0), length: 1 },
        { name: 'Auth Data', value: bytesToHex(authData), displayValue: `${authData.length} bytes`, offset: off(4), length: authData.length },
      );
    }
  } else if (type === 8) { // HASH v1
    const data = body.createSubReader(body.remaining).readRemaining();
    children.push({ name: 'Hash Data', value: bytesToHex(data), displayValue: `${data.length} bytes`, offset: off(0), length: data.length });
  } else if (type === 10 || type === 40) { // Nonce
    const data = body.createSubReader(body.remaining).readRemaining();
    children.push({ name: 'Nonce Data', value: bytesToHex(data), displayValue: `${data.length} bytes`, offset: off(0), length: data.length });
  } else if (type === 13 || type === 43) { // VID
    const data = body.createSubReader(body.remaining).readRemaining();
    const printable = data.length > 0 && [...data].every((b) => b >= 0x20 && b <= 0x7e);
    children.push({
      name: 'Vendor ID Data',
      value: bytesToHex(data),
      displayValue: printable ? `${bytesToString(data)} (hash: ${bytesToHex(data)})` : `${data.length} bytes`,
      offset: off(0),
      length: data.length,
    });
  } else if (type === 11 || type === 41) { // Notify (IKEv1 RFC 2408 section 3.14 / IKEv2 RFC 7296)
    const isV1Notify = type === 11;
    if (body.remaining >= (isV1Notify ? 8 : 4)) {
      // IKEv1 Notification carries a 4-byte DOI before Protocol-ID / SPI Size.
      if (isV1Notify) {
        const doi = body.readUint32();
        children.push({ name: 'DOI', value: doi, displayValue: doi === 1 ? 'IPsec DOI (1)' : `${doi}`, offset: off(0), length: 4 });
      }
      const protocolId = body.readUint8();
      const spiSize = body.readUint8();
      const msgType = body.readUint16();
      const spiData = body.createSubReader(spiSize).readRemaining();
      const notifyData = body.createSubReader(body.remaining).readRemaining();
      const notifyName = IKE_NOTIFY_TYPES[msgType] ?? `Type ${msgType}`;
      // IKEv1 carries a 4-byte DOI first; IKEv2 has no DOI, so its fixed
      // fields start at body offset 0 (Protocol@0, SPI Size@1, Type@2, SPI@4).
      const base = isV1Notify ? 4 : 0;
      children.push(
        { name: 'Protocol ID', value: protocolId, displayValue: `${protocolId === 1 ? 'IKE' : protocolId === 3 ? 'ESP' : protocolId === 4 ? 'AH' : protocolId} (${protocolId})`, offset: off(base), length: 1 },
        { name: 'SPI Size', value: spiSize, displayValue: `${spiSize} bytes`, offset: off(base + 1), length: 1 },
        { name: 'Notify Message Type', value: msgType, displayValue: `${notifyName} (${msgType})`, offset: off(base + 2), length: 2 },
        { name: 'SPI', value: bytesToHex(spiData), displayValue: spiSize > 0 ? bytesToHex(spiData) : '(absent)', offset: off(base + 4), length: spiData.length },
        { name: 'Notification Data', value: bytesToHex(notifyData), displayValue: notifyData.length > 0 ? `${notifyData.length} bytes` : '(absent)', offset: off(base + 4 + spiData.length), length: notifyData.length },
      );
    }
  } else if (type === 12 || type === 42) { // Delete (IKEv1 RFC 2408 section 3.15 / IKEv2 RFC 7296)
    const isV1Delete = type === 12;
    if (body.remaining >= (isV1Delete ? 8 : 4)) {
      // IKEv1 Delete carries a 4-byte DOI before Protocol-ID / SPI Size.
      if (isV1Delete) {
        const doi = body.readUint32();
        children.push({ name: 'DOI', value: doi, displayValue: doi === 1 ? 'IPsec DOI (1)' : `${doi}`, offset: off(0), length: 4 });
      }
      const protocolId = body.readUint8();
      const spiSize = body.readUint8();
      const spiCount = body.readUint16();
      const spiData = body.createSubReader(spiSize * spiCount).readRemaining();
      // Same v1/v2 base rule as Notify: v1 has the 4-byte DOI prefix, v2 does not.
      const base = isV1Delete ? 4 : 0;
      children.push(
        { name: 'Protocol ID', value: protocolId, displayValue: `${protocolId === 1 ? 'IKE' : protocolId === 3 ? 'ESP' : protocolId === 4 ? 'AH' : protocolId} (${protocolId})`, offset: off(base), length: 1 },
        { name: 'SPI Size', value: spiSize, displayValue: `${spiSize} bytes`, offset: off(base + 1), length: 1 },
        { name: 'Number of SPIs', value: spiCount, displayValue: `${spiCount}`, offset: off(base + 2), length: 2 },
        { name: 'SPI List', value: bytesToHex(spiData), displayValue: spiData.length > 0 ? `${spiCount} x ${spiSize}B: ${bytesToHex(spiData)}` : '(absent)', offset: off(base + 4), length: spiData.length },
      );
    }
  } else if (type === 44 || type === 45) { // TSi / TSr (RFC 7296 section 3.14.1)
    if (body.remaining >= 4) {
      const tsCount = body.readUint8();
      body.readUint24(); // reserved
      const tsChildren: ParsedField[] = [];
      let guard = 0;
      while (body.remaining >= 8 && guard++ < tsCount) {
        // Entries start right after the 4-byte TS header (count + reserved).
        const tsOffset = off(body.length - body.remaining);
        const tsType = body.readUint8();
        const ipProto = body.readUint8();
        const selectorLen = body.readUint16();
        if (selectorLen < 8) break;
        const startPort = body.readUint16();
        const endPort = body.readUint16();
        const addrLen = tsType === 7 ? 4 : tsType === 8 ? 16 : 0;
        // Selector body bounded by Selector Length (8 fixed bytes already read).
        const tsSub = body.createSubReader(Math.max(0, Math.min(selectorLen - 8, body.remaining)));
        const startAddr = tsSub.createSubReader(addrLen).readRemaining();
        // End Address immediately follows Start Address and is also addrLen bytes.
        const endAddr = tsSub.createSubReader(addrLen).readRemaining();
        const fmt = (bs: Uint8Array): string => (bs.length === 4 ? bytesToIPv4(bs) : bs.length === 16 ? bytesToIPv6(bs) : '(truncated)');
        tsChildren.push({
          name: `Traffic Selector ${tsChildren.length + 1}`,
          value: tsType,
          displayValue: `TS Type ${tsType === 7 ? 'IPv4 (7)' : tsType === 8 ? 'IPv6 (8)' : tsType}, Proto ${ipProto}, Port ${startPort === 0 && endPort === 0xffff ? '0-65535 (any)' : `${startPort}-${endPort}`}`,
          offset: tsOffset,
          length: 8 + startAddr.length + endAddr.length,
          children: [
            { name: 'TS Type', value: tsType, displayValue: `${tsType === 7 ? 'IPv4 (7)' : tsType === 8 ? 'IPv6 (8)' : tsType}`, offset: tsOffset, length: 1 },
            { name: 'IP Protocol ID', value: ipProto, displayValue: `${ipProto}`, offset: tsOffset + 1, length: 1 },
            { name: 'Selector Length', value: selectorLen, displayValue: `${selectorLen} bytes`, offset: tsOffset + 2, length: 2 },
            { name: 'Start Port', value: startPort, displayValue: `${startPort}`, offset: tsOffset + 4, length: 2 },
            { name: 'End Port', value: endPort, displayValue: `${endPort}`, offset: tsOffset + 6, length: 2 },
            { name: 'Start Address', value: fmt(startAddr), displayValue: fmt(startAddr), offset: tsOffset + 8, length: startAddr.length },
            { name: 'End Address', value: fmt(endAddr), displayValue: fmt(endAddr), offset: tsOffset + 8 + startAddr.length, length: endAddr.length },
          ],
        });
      }
      children.push(
        { name: 'Number of Traffic Selectors', value: tsCount, displayValue: `${tsCount}`, offset: off(0), length: 1 },
        { name: 'Traffic Selectors', value: tsChildren.length, displayValue: `${tsChildren.length} selector(s)`, offset: off(4), length: body.length - 4, children: tsChildren.length > 0 ? tsChildren : undefined },
      );
    }
  } else if (type === 47) { // CP (Configuration Payload, RFC 7296 section 3.15.1)
    if (body.remaining >= 4) {
      const cfgType = body.readUint8();
      body.readUint24(); // reserved
      const cfgNames: Record<number, string> = { 1: 'CFG_REQUEST (1)', 2: 'CFG_REPLY (2)', 3: 'CFG_SET (3)', 4: 'CFG_ACK (4)' };
      const attrChildren: ParsedField[] = [];
      let guard = 0;
      while (body.remaining >= 4 && guard++ < 32) {
        const attrOffset = off(4 + (body.length - body.remaining));
        const word = body.readUint16();
        const rBit = (word >>> 15) & 1;
        const attrType = word & 0x7fff;
        const attrLen = body.readUint16();
        // Length covers ONLY the Value bytes (the 4-byte attribute header is not subtracted).
        const attrData = body.createSubReader(attrLen).readRemaining();
        attrChildren.push({
          name: `CFG Attribute ${attrType}`,
          value: attrType,
          displayValue: `${IKE_CFG_ATTRS[attrType] ?? `Attribute ${attrType}`}, R=${rBit}, ${attrData.length} bytes`,
          offset: attrOffset,
          length: 4 + attrData.length,
        });
      }
      children.push(
        { name: 'CFG Type', value: cfgType, displayValue: `${cfgNames[cfgType] ?? cfgType}`, offset: off(0), length: 1 },
        { name: 'CFG Attributes', value: attrChildren.length, displayValue: `${attrChildren.length} attribute(s)`, offset: off(4), length: body.length, children: attrChildren.length > 0 ? attrChildren : undefined },
      );
    }
  } else if (type === 46) { // SK Encrypted
    const ivLen = body.remaining >= 48 ? 16 : Math.max(0, Math.min(16, body.remaining - 16));
    const iv = body.createSubReader(ivLen).readRemaining();
    const rest = body.createSubReader(body.remaining).readRemaining();
    const icvLen = rest.length >= 32 ? 16 : 0;
    const encrypted = rest.subarray(0, rest.length - icvLen);
    const icv = rest.subarray(rest.length - icvLen);
    children.push(
      { name: 'Initialization Vector (IV)', value: bytesToHex(iv), displayValue: `${iv.length} bytes`, offset: off(0), length: iv.length },
      { name: 'Encrypted Payload Data', value: bytesToHex(encrypted), displayValue: `${encrypted.length} bytes (encrypted)`, offset: off(ivLen), length: encrypted.length },
      { name: 'Integrity Check Value (ICV)', value: bytesToHex(icv), displayValue: icvLen > 0 ? `${icvLen} bytes (integrity protected, not decryptable here)` : '(absent)', offset: off(ivLen + encrypted.length), length: icvLen },
    );
  } else if (body.remaining > 0) {
    const data = body.createSubReader(body.remaining).readRemaining();
    children.push({ name: 'Payload Data', value: bytesToHex(data), displayValue: `${data.length} bytes`, offset: off(0), length: data.length });
  }
  return children;
}

/** IKE header flags per version (IKEv1: E/C/A, IKEv2: I/V/R). */
function flagChildren(flags: number, major: number, offset: number): ParsedField[] {
  if (major === 1) {
    return [
      { name: 'Encryption', value: (flags & 0x01) !== 0 ? 1 : 0, displayValue: (flags & 0x01) !== 0 ? '1 (encrypted)' : '0 (cleartext)', offset, length: 1, bitOffset: 7, bitLength: 1 },
      { name: 'Commit', value: (flags & 0x02) !== 0 ? 1 : 0, displayValue: `${(flags & 0x02) !== 0 ? 1 : 0}`, offset, length: 1, bitOffset: 6, bitLength: 1 },
      { name: 'Auth Only', value: (flags & 0x04) !== 0 ? 1 : 0, displayValue: `${(flags & 0x04) !== 0 ? 1 : 0}`, offset, length: 1, bitOffset: 5, bitLength: 1 },
    ];
  }
  return [
    // MSB-0 bit numbering: I(0x08)=bit 4, V(0x10)=bit 3, R(0x20)=bit 2.
    { name: 'Initiator (I)', value: (flags & 0x08) !== 0 ? 1 : 0, displayValue: `${(flags & 0x08) !== 0 ? 1 : 0}`, offset, length: 1, bitOffset: 4, bitLength: 1 },
    { name: 'Version (V)', value: (flags & 0x10) !== 0 ? 1 : 0, displayValue: `${(flags & 0x10) !== 0 ? 1 : 0}`, offset, length: 1, bitOffset: 3, bitLength: 1 },
    { name: 'Response (R)', value: (flags & 0x20) !== 0 ? 1 : 0, displayValue: `${(flags & 0x20) !== 0 ? 1 : 0}`, offset, length: 1, bitOffset: 2, bitLength: 1 },
  ];
}

/**
 * IKE core parser (after NAT-T disambiguation).
 */
export function parseIKE(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 28) return null;
  void context; // IKE has no context dependencies

  const startOffset = reader.absoluteOffset;
  const initSpi = reader.readBytes(8);
  reader.customField('Initiator SPI', bytesToHex(initSpi, true), bytesToHex(initSpi, true), startOffset, 8);
  const respSpi = reader.readBytes(8);
  reader.customField('Responder SPI', bytesToHex(respSpi, true), bytesToHex(respSpi, true), startOffset + 8, 8);
  const nextPayload = reader.fieldUint8('Next Payload', {
    displayValue: (v) => `${payloadName(v)} (${v})`,
  });
  const verByte = reader.readUint8();
  const majorVer = verByte >> 4;
  const minorVer = verByte & 0x0f;
  reader.customField('Version', verByte, `${majorVer}.${minorVer} (IKEv${majorVer})`, startOffset + 17, 1);
  const exchangeType = reader.fieldUint8('Exchange Type', {
    displayValue: (v) => `${IKE_EXCHANGE_TYPES[v] ?? v} (${v})`,
  });
  const flags = reader.fieldUint8('Flags', {
    displayValue: (v) => `${toHex(v, 2)}${majorVer === 2 ? ` (I=${(v >> 3) & 1}, V=${(v >> 4) & 1}, R=${(v >> 5) & 1})` : ` (E=${v & 1}, C=${(v >> 1) & 1}, A=${(v >> 2) & 1})`}`,
  });
  reader.customField('Flag Bits', flags, `${majorVer === 2 ? 'IKEv2' : 'IKEv1'} flag bit decoding`, startOffset + 19, 1, {
    description: 'IKEv1: Encryption/Commit/AuthOnly; IKEv2: Initiator/Version/Response',
    children: flagChildren(flags, majorVer, startOffset + 19),
  });
  const messageId = reader.fieldUint32('Message ID', { displayValue: (v) => `${toHex(v, 8)} (${v})` });
  const msgLength = reader.fieldUint32('Length', { displayValue: (v) => `${v} bytes` });

  const ikeVer = majorVer === 2 ? 'IKEv2' : 'ISAKMP (IKEv1)';
  const exchName = IKE_EXCHANGE_TYPES[exchangeType] ?? `Type ${exchangeType}`;

  // Payload chain strictly bounded by min(msgLength, remaining) - 28.
  const bodyLen = Math.max(0, Math.min(msgLength - 28, reader.remaining));
  const body = reader.createSubReader(bodyLen);
  let currentPayload = nextPayload;
  let payloadCount = 0;
  while (currentPayload !== 0 && body.remaining >= 4 && payloadCount++ < 64) {
    const pStart = startOffset + 28 + (body.length - body.remaining);
    const pNext = body.readUint8();
    const pResv = body.readUint8();
    const pLen = body.readUint16();
    const criticalBit = (pResv >> 7) & 0x01;
    const reservedBits = pResv & 0x7f;
    if (pLen < 4) break;
    const pBody = body.createSubReader(pLen - 4);
    const children = decodePayloadBody(currentPayload, pBody, pStart);
    reader.customField(
      `Payload: ${payloadName(currentPayload)}`,
      currentPayload,
      `${payloadName(currentPayload)} (Length: ${pLen} bytes, Next: ${payloadName(pNext)})`,
      pStart,
      Math.min(pLen, pBody.length + 4),
      {
        description: `IKE ${majorVer === 2 ? 'v2' : 'v1'} payload type ${currentPayload}`,
        children: [
          { name: 'Next Payload', value: pNext, displayValue: `${payloadName(pNext)} (${pNext})`, offset: pStart, length: 1 },
          ...(majorVer === 2
            ? [
                {
                  name: 'Critical (C)',
                  value: criticalBit,
                  displayValue: criticalBit ? '1 (Critical: unknown payload must be rejected)' : '0 (Not critical: unknown payload may be skipped)',
                  description: 'IKEv2 C (Critical) 1 bit: 置 1 表示接收者无法识别该负载类型时必须拒绝报文; 置 0 时可跳过',
                  offset: pStart + 1,
                  length: 1,
                  bitOffset: 0,
                  bitLength: 1,
                },
                {
                  name: 'Reserved',
                  value: reservedBits,
                  displayValue: `${reservedBits} (${toHex(reservedBits, 2)}, must be 0 on send and ignored on receipt)`,
                  description: 'IKEv2 Reserved 7 bits: 发送时必须置 0, 接收时忽略',
                  offset: pStart + 1,
                  length: 1,
                  bitOffset: 1,
                  bitLength: 7,
                },
              ]
            : [
                {
                  name: 'Reserved',
                  value: pResv,
                  displayValue: `${pResv} (${toHex(pResv, 2)})`,
                  description: 'IKEv1 第二个字节为 8-bit Reserved (发送时置 0, 接收时忽略)',
                  offset: pStart + 1,
                  length: 1,
                  bitOffset: 0,
                  bitLength: 8,
                },
              ]),
          { name: 'Payload Length', value: pLen, displayValue: `${pLen} bytes`, offset: pStart + 2, length: 2 },
          ...children,
        ],
      },
    );
    currentPayload = pNext;
  }
  if (body.remaining > 0) body.skip(body.remaining);
  reader.skip(reader.remaining); // consume trailing bytes beyond the declared message length
  const consumed = reader.absoluteOffset - startOffset;

  return {
    id: `layer_ike_${startOffset}`,
    protocol: ikeVer,
    layerCategory: 'Application',
    summary: `${ikeVer} ${exchName}, MsgID: ${toHex(messageId, 8)}, Initiator SPI ${bytesToHex(initSpi, true)}`,
    headerLength: Math.min(msgLength, consumed),
    offset: startOffset,
    length: consumed,
    fields: reader.fields,
    payload: null,
    nextProtocol: null,
    docKey: 'cd_feature_ipsec_ike',
    color: '#818cf8',
    truncated: reader.truncated ? true : undefined,
  };
}

/**
 * IKE NAT-T keepalive (RFC 3948 Section 4): a single 0xFF byte.
 */
function parseNatKeepalive(reader: PacketReader): ParsedLayer {
  const startOffset = reader.absoluteOffset;
  reader.readBytes(1);
  reader.customField('NAT-T Keepalive', 0xff, '0xFF (NAT-T keepalive, RFC 3948 Section 4)', startOffset, 1, {
    description: '单字节 0xFF, 用于刷新 NAT 中间盒映射, 无实际数据',
  });
  return {
    id: `layer_natkeepalive_${startOffset}`,
    protocol: 'IKE NAT-T Keepalive',
    layerCategory: 'Application',
    summary: 'IKE NAT-T Keepalive (0xFF, RFC 3948)',
    headerLength: 1,
    offset: startOffset,
    length: 1,
    fields: reader.fields,
    payload: null,
    nextProtocol: null,
    docKey: 'cd_feature_ipsec_ike',
    color: '#818cf8',
  };
}

/**
 * IPSec Authentication Header (AH, IP Proto 51).
 */
export function parseAH(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 12) return null;
  const startOffset = reader.absoluteOffset;
  const nextHeader = reader.readUint8();
  const payloadLenField = reader.readUint8();
  const totalLength = (payloadLenField + 2) * 4;
  const malformed = totalLength < 12;
  const reserved = reader.readUint16();
  const spi = reader.readUint32();
  const seq = reader.readUint32();
  const icvLen = malformed ? 0 : Math.min(totalLength - 12, reader.remaining);
  const icv = reader.createSubReader(icvLen).readRemaining();

  reader.customField(
    'Authentication Header (AH)',
    spi,
    `AH (SPI: ${toHex(spi, 8)}, Seq: ${seq}, Next: ${IP_PROTOCOLS[nextHeader] ?? nextHeader})`,
    startOffset,
    Math.max(totalLength, 12),
    {
      description: 'IPSec 认证头 (RFC 4302), 为 IP 包提供无连接完整性与数据源认证',
      children: [
        { name: 'Next Header', value: nextHeader, displayValue: `${IP_PROTOCOLS[nextHeader] ?? nextHeader} (${nextHeader})`, offset: startOffset, length: 1 },
        { name: 'Payload Length', value: payloadLenField, displayValue: `${payloadLenField} (${totalLength} bytes total)`, offset: startOffset + 1, length: 1 },
        { name: 'Reserved', value: reserved, displayValue: toHex(reserved, 4), offset: startOffset + 2, length: 2 },
        { name: 'Security Parameters Index (SPI)', value: spi, displayValue: `${toHex(spi, 8)} (${spi})`, offset: startOffset + 4, length: 4 },
        { name: 'Sequence Number', value: seq, displayValue: `${seq}`, offset: startOffset + 8, length: 4 },
        { name: 'Integrity Check Value (ICV)', value: bytesToHex(icv), displayValue: icv.length > 0 ? `${bytesToHex(icv)} (${icv.length} bytes)` : '(absent)', offset: startOffset + 12, length: icv.length },
      ],
    },
  );

  const payload = reader.readRemaining();
  if (malformed) {
    reader.customField(
      'AH Warning',
      malformed,
      `Malformed AH: payload length field ${payloadLenField} implies ${totalLength} bytes (< 12)`,
      startOffset + 1,
      1,
      { tags: ['Warning'], description: 'AH Payload Length 字段异常' },
    );
  }

  let next: NextRef = null;
  if (nextHeader === 143) next = 'ethernet';
  else if (nextHeader !== 59) next = { ns: 'ipproto', value: nextHeader };
  context.ipProto = 51;

  return {
    id: `layer_ah_${startOffset}`,
    protocol: 'AH',
    layerCategory: 'Network',
    summary: `IPSec Authentication Header, SPI: ${toHex(spi, 8)}, Seq: ${seq}, Next: ${IP_PROTOCOLS[nextHeader] ?? nextHeader}${malformed ? ' (malformed length)' : ''}`,
    headerLength: Math.max(totalLength, 12),
    offset: startOffset,
    length: Math.max(totalLength, 12) + payload.length,
    fields: reader.fields,
    payload: payload.length > 0 && !malformed ? payload : null,
    payloadOffset: payload.length > 0 && !malformed ? startOffset + Math.max(totalLength, 12) : undefined,
    nextProtocol: next,
    docKey: 'cd_feature_ipsec_ah',
    color: '#6366f1',
    truncated: reader.truncated ? true : undefined,
  };
}

/**
 * IPSec Encapsulating Security Payload (ESP, IP Proto 50).
 */
export function parseESP(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 8) return null;
  const startOffset = reader.absoluteOffset;
  const spi = reader.readUint32();
  const seq = reader.readUint32();
  const encrypted = reader.readRemaining();
  reader.customField('Security Parameters Index (SPI)', spi, `${toHex(spi, 8)} (${spi})`, startOffset, 4, { description: 'SPI 标识安全关联 (SA)' });
  reader.customField('Sequence Number', seq, `${seq}`, startOffset + 4, 4, { description: '单调递增序列号, 用于抗重放保护' });
  reader.customField('Encrypted Payload / ICV', bytesToHex(encrypted), encrypted.length > 0 ? `${encrypted.length} bytes (encrypted; includes IV / padding / next-header and the ICV trailer, not decryptable without the SA keys)` : '(absent)', startOffset + 8, encrypted.length, {
    description: '加密载荷与尾部 ICV, 无法在不掌握 SA 密钥的情况下解密',
  });
  context.ipProto = 50;
  return {
    id: `layer_esp_${startOffset}`,
    protocol: 'ESP',
    layerCategory: 'Network',
    summary: `IPSec ESP, SPI: ${toHex(spi, 8)}, Seq: ${seq} (encrypted payload + ICV)`,
    headerLength: 8,
    offset: startOffset,
    length: 8 + encrypted.length,
    fields: reader.fields,
    payload: null,
    nextProtocol: null,
    docKey: 'cd_feature_ipsec_esp',
    color: '#6366f1',
    truncated: reader.truncated ? true : undefined,
  };
}

/**
 * IKE entry point: disambiguates UDP 4500 NAT-T traffic (RFC 3948) first,
 * then parses the IKE/ISAKMP message.
 */
export function parseIKEEntry(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  const isNatT = context.srcPort === 4500 || context.dstPort === 4500;
  if (isNatT) {
    if (reader.remaining === 1 && reader.peekUint8(0) === 0xff) {
      return parseNatKeepalive(reader);
    }
    if (reader.remaining >= 4 && reader.peekUint32(0) === 0) {
      const markerOffset = reader.absoluteOffset;
      reader.customField('Non-ESP Marker', 0, '0x00000000 (RFC 3948 Non-ESP marker: IKE follows)', markerOffset, 4, {
        description: 'RFC 3948: 4 字节全零标记表明后续是 IKE 报文而非 ESP 报文',
      });
      reader.skip(4);
    } else if (reader.remaining >= 8 && reader.peekUint32(0) !== 0) {
      // NAT-T encapsulated ESP: the first 4 bytes are a non-zero ESP SPI.
      const espLayer = parseESP(reader, context);
      if (espLayer !== null) {
        return {
          ...espLayer,
          id: `layer_nat_t_esp_${espLayer.offset}`,
          protocol: 'ESP (NAT-T)',
          summary: `${espLayer.summary} (NAT-T encapsulated, RFC 3948)`,
        };
      }
      return null;
    }
  }
  return parseIKE(reader, context);
}

// Registration.
registry.register('ah', parseAH);
registry.registerIpProto(51, 'ah');
registry.register('esp', parseESP);
registry.registerIpProto(50, 'esp');
registry.register('ike', parseIKEEntry, ['isakmp', 'ikev2']);
registry.registerUdpPort(500, 'ike');
registry.registerUdpPort(4500, 'ike');
