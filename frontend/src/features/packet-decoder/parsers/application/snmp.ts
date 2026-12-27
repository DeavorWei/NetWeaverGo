// Packet Decoder - SNMP parser (application/snmp.ts).
// Huawei《报文详细介绍》alignment: SNMPv1 / SNMPv2c / SNMPv3 报文格式 (RFC 1157 /
// RFC 1905 / RFC 3412). The SNMPv3 branch is checked FIRST (the legacy parser
// never reached it because v1/v2c matched first).

import type { ParsedLayer, ParseContext, ParsedField, ProtocolRef } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { parseASN1, parseNestedBER, convertASN1ToFields, type ASN1Element } from '../../engine/asn1';
import { bytesToHex, bytesToString, toHex } from '../../engine/utils';

const SNMP_VERSIONS: Record<number, string> = {
  0: 'SNMPv1 (0)',
  1: 'SNMPv2c (1)',
  3: 'SNMPv3 (3)',
};

/** PDU types: Context-Specific constructed tags [0..8]. */
const SNMP_PDU_TYPES: Record<number, string> = {
  0: 'GetRequest-PDU (0)',
  1: 'GetNextRequest-PDU (1)',
  2: 'Response-PDU (2)',
  3: 'SetRequest-PDU (3)',
  4: 'Trap-v1 (4)',
  5: 'GetBulkRequest-PDU (5)',
  6: 'InformRequest-PDU (6)',
  7: 'SNMPv2-Trap-PDU (7)',
  8: 'Report-PDU (8)',
};

export const SNMP_ERROR_STATUS: Record<number, string> = {
  0: 'noError (0)',
  1: 'tooBig (1)',
  2: 'noSuchName (2)',
  3: 'badValue (3)',
  4: 'readOnly (4)',
  5: 'genErr (5)',
  6: 'noAccess (6)',
  7: 'wrongType (7)',
  8: 'wrongLength (8)',
  9: 'wrongEncoding (9)',
  10: 'wrongValue (10)',
  11: 'noCreation (11)',
  12: 'inconsistentValue (12)',
  13: 'resourceUnavailable (13)',
  14: 'commitFailed (14)',
  15: 'undoFailed (15)',
  16: 'authorizationError (16)',
  17: 'notWritable (17)',
  18: 'inconsistentName (18)',
};

/** SNMPv1 generic traps (RFC 1157). */
const SNMP_GENERIC_TRAPS: Record<number, string> = {
  0: 'coldStart (0)',
  1: 'warmStart (1)',
  2: 'linkDown (2)',
  3: 'linkUp (3)',
  4: 'authenticationFailure (4)',
  5: 'egpNeighborLoss (5)',
  6: 'enterpriseSpecific (6)',
};

/** SMI application type names (tag class 1). */
const SMI_APP_TYPES: Record<number, string> = {
  0: 'IpAddress',
  1: 'Counter32',
  2: 'Gauge32 (Unsigned32)',
  3: 'TimeTicks',
  4: 'Opaque',
  5: 'NsapAddress',
  6: 'Counter64',
};

/** SNMPv2c varbind value exceptions (context-specific primitive tags 0/1/2). */
const SNMP_EXCEPTIONS: Record<number, string> = {
  0: 'noSuchObject [0]',
  1: 'noSuchInstance [1]',
  2: 'endOfMibView [2]',
};

function addField(
  list: ParsedField[],
  name: string,
  value: unknown,
  displayValue: string,
  offset: number,
  length: number,
  children?: ParsedField[],
): ParsedField {
  const field: ParsedField = { name, value, displayValue, offset, length };
  if (children && children.length > 0) field.children = children;
  list.push(field);
  return field;
}

/** Unsigned big-endian integer from BER content octets. */
function decodeUint(bytes: Uint8Array): number {
  let val = 0;
  for (const b of bytes) val = val * 256 + (b & 0xff);
  return val;
}

/** Unsigned big-endian integer as bigint (Counter64). */
function decodeUint64(bytes: Uint8Array): bigint {
  let val = 0n;
  for (const b of bytes) val = (val << 8n) | BigInt(b & 0xff);
  return val;
}

/** Human-readable type name for a varbind value element. */
function smiTypeName(elem: ASN1Element): string {
  if (elem.tagClass === 1) return SMI_APP_TYPES[elem.tagNumber] ?? `APPLICATION [${elem.tagNumber}]`;
  if (elem.tagClass === 2 && !elem.isConstructed) {
    return SNMP_EXCEPTIONS[elem.tagNumber] ?? `CONTEXT-SPECIFIC [${elem.tagNumber}]`;
  }
  return elem.typeName;
}

/** Human-readable value for a varbind value element. */
function formatSmiValue(elem: ASN1Element): string {
  if (elem.tagClass === 1) {
    if (elem.tagNumber === 0 && elem.data.length === 4) {
      return `${elem.data[0]}.${elem.data[1]}.${elem.data[2]}.${elem.data[3]}`;
    }
    if (elem.tagNumber === 6) return decodeUint64(elem.data).toString();
    if (elem.tagNumber === 1 || elem.tagNumber === 2 || elem.tagNumber === 3) return `${decodeUint(elem.data)}`;
    return bytesToHex(elem.data);
  }
  if (elem.tagClass === 2 && !elem.isConstructed) {
    return SNMP_EXCEPTIONS[elem.tagNumber] ?? bytesToHex(elem.data);
  }
  if (elem.value === undefined || elem.value === null) return elem.data.length > 0 ? bytesToHex(elem.data) : 'NULL';
  if (elem.typeName === 'NULL') return 'NULL';
  return String(elem.value);
}

/** VarBindList -> VarBind[i] (OID + typed value / exceptions). */
function parseVarBindList(vbElem: ASN1Element | undefined, list: ParsedField[]): number {
  if (!vbElem || !vbElem.children) return 0;
  vbElem.children.forEach((vb, i) => {
    const children: ParsedField[] = [];
    let oid = '(unknown)';
    let valueDisplay = '(none)';
    let typeName = '';
    if (vb.children && vb.children.length >= 2) {
      const oidElem = vb.children[0];
      const valElem = vb.children[1];
      if (oidElem && valElem) {
        oid = typeof oidElem.value === 'string' ? oidElem.value : bytesToHex(oidElem.data);
        children.push({ name: 'OID', value: oid, displayValue: oid, offset: oidElem.offset, length: oidElem.length });
        typeName = smiTypeName(valElem);
        valueDisplay = formatSmiValue(valElem);
        children.push({ name: typeName, value: valueDisplay, displayValue: valueDisplay, offset: valElem.offset, length: valElem.length });
      }
    }
    list.push({
      name: `VarBind[${i}]`,
      value: `${oid} = ${valueDisplay}`,
      displayValue: `${typeName ? `${typeName}: ` : ''}${oid} = ${valueDisplay}`,
      offset: vb.offset,
      length: vb.length,
      children,
    });
  });
  return vbElem.children.length;
}

/** Shared PDU body decode: request-id, error-status / non-repeaters, index / max-repetitions, varbinds. */
function decodePduBody(pduElem: ASN1Element, list: ParsedField[], isV1Trap: boolean): void {
  if (!pduElem.children) return;
  const c = pduElem.children;
  if (isV1Trap && c.length >= 5) {
    const c0 = c[0];
    const c1 = c[1];
    const c2 = c[2];
    const c3 = c[3];
    const c4 = c[4];
    const c5 = c[5];
    if (!c0 || !c1 || !c2 || !c3 || !c4) return;
    // Trap-v1 (RFC 1157): Enterprise OID, Agent Address, Generic Trap, Specific Trap, Timestamp.
    const enterprise = typeof c0.value === 'string' ? c0.value : bytesToHex(c0.data);
    addField(list, 'Enterprise OID', enterprise, enterprise, c0.offset, c0.length);
    const agentDisplay = c1.data.length === 4 ? `${c1.data[0] ?? 0}.${c1.data[1] ?? 0}.${c1.data[2] ?? 0}.${c1.data[3] ?? 0}` : bytesToHex(c1.data);
    addField(list, 'Agent Address', agentDisplay, agentDisplay, c1.offset, c1.length);
    const generic = decodeUint(c2.data);
    addField(list, 'Generic Trap', generic, SNMP_GENERIC_TRAPS[generic] ?? `${generic}`, c2.offset, c2.length);
    const specific = decodeUint(c3.data);
    addField(list, 'Specific Trap', specific, `${specific}`, c3.offset, c3.length);
    const timeStamp = decodeUint(c4.data);
    addField(list, 'TimeStamp (TimeTicks)', timeStamp, `${timeStamp} (hundredths of a second)`, c4.offset, c4.length);
    if (c5) {
      const vbField: ParsedField[] = [];
      const count = parseVarBindList(c5, vbField);
      if (count > 0) addField(list, 'VarBindList', `${count} varbinds`, `${count} varbinds`, c5.offset, c5.length, vbField);
    }
    return;
  }
  const c0 = c[0];
  const c1 = c[1];
  const c2 = c[2];
  const c3 = c[3];
  if (!c0 || !c1 || !c2) return;
  const reqId = Number(c0.value ?? decodeUint(c0.data));
  addField(list, 'Request-ID', reqId, `${reqId}`, c0.offset, c0.length);
  const statusNum = decodeUint(c1.data);
  if (pduElem.tagNumber === 5) {
    // GetBulkRequest: Non-Repeaters + Max-Repetitions.
    addField(list, 'Non-Repeaters', statusNum, `${statusNum}`, c1.offset, c1.length);
    const maxRep = decodeUint(c2.data);
    addField(list, 'Max-Repetitions', maxRep, `${maxRep}`, c2.offset, c2.length);
  } else {
    addField(list, 'Error-Status', statusNum, SNMP_ERROR_STATUS[statusNum] ?? `${statusNum}`, c1.offset, c1.length);
    const errIndex = decodeUint(c2.data);
    addField(list, 'Error-Index', errIndex, `${errIndex}`, c2.offset, c2.length);
  }
  if (c3) {
    const vbField: ParsedField[] = [];
    const count = parseVarBindList(c3, vbField);
    if (count > 0) addField(list, 'VarBindList', `${count} varbinds`, `${count} varbinds`, c3.offset, c3.length, vbField);
  }
}

/**
 * SNMP over UDP/161 (requests & responses) and UDP/162 (+10161/10162) traps.
 * The version check happens FIRST: vNum === 3 is the SNMPv3 branch.
 */
export function parseSNMP(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 6) return null;
  const startOffset = reader.absoluteOffset;
  const raw = reader.readBytes(reader.remaining);
  const root = parseASN1(raw, startOffset);
  if (!root || !root.children || root.children.length < 2) return null;

  const fields: ParsedField[] = [];
  let docKey = 'cd_feature_snmp_message';
  let summary = 'SNMP Message';
  const versionElem = root.children[0];
  if (!versionElem) return null;
  const vNum = versionElem.value !== undefined ? Number(versionElem.value) : -1;
  const versionDisplay = SNMP_VERSIONS[vNum] ?? `Version ${vNum}`;

  if (vNum === 3) {
    // ---------------- SNMPv3 (RFC 3412): msgGlobalData / USM / ScopedPDU ----------------
    docKey = 'cd_feature_snmpv3_message';
    const children = root.children;
    let msgId = 0;
    const globalElem = children[1];
    if (globalElem && globalElem.children && globalElem.children.length >= 4) {
      const g0 = globalElem.children[0];
      const g1 = globalElem.children[1];
      const g2 = globalElem.children[2];
      const g3 = globalElem.children[3];
      if (g0 && g1 && g2 && g3) {
        msgId = Number(g0.value ?? decodeUint(g0.data));
        const msgMaxSize = Number(g1.value ?? decodeUint(g1.data));
        const flagsByte = g2.data.length > 0 ? (g2.data[0] ?? 0) : 0;
        const secModel = Number(g3.value ?? decodeUint(g3.data));
        const flagsValOff = g2.offset + g2.headerLength;
        addField(fields, 'msgID', msgId, `${msgId}`, g0.offset, g0.length);
        addField(fields, 'msgMaxSize', msgMaxSize, `${msgMaxSize} bytes`, g1.offset, g1.length);
        addField(fields, 'msgFlags', flagsByte, `${toHex(flagsByte, 2)} (auth:${flagsByte & 1}, priv:${(flagsByte >>> 1) & 1}, reportable:${(flagsByte >>> 2) & 1})`, g2.offset, g2.length, g2.data.length >= 1 ? [
          { name: 'Authentication Flag', value: flagsByte & 1, displayValue: `${flagsByte & 1}`, offset: flagsValOff, length: 1, bitOffset: 7, bitLength: 1 },
          { name: 'Privacy Flag', value: (flagsByte >>> 1) & 1, displayValue: `${(flagsByte >>> 1) & 1}`, offset: flagsValOff, length: 1, bitOffset: 6, bitLength: 1 },
          { name: 'Reportable Flag', value: (flagsByte >>> 2) & 1, displayValue: `${(flagsByte >>> 2) & 1}`, offset: flagsValOff, length: 1, bitOffset: 5, bitLength: 1 },
        ] : undefined);
        addField(fields, 'msgSecurityModel', secModel, secModel === 3 ? 'USM (3)' : `${secModel}`, g3.offset, g3.length);
      }
    }
    const secElem = children[2];
    let userName = '';
    if (secElem && secElem.data.length > 0) {
      // msgSecurityParameters is an OCTET STRING wrapping UsmSecurityParameters SEQUENCE.
      const secParsed = parseNestedBER(secElem.data, secElem.offset + secElem.headerLength);
      const usmParams = secParsed.length === 1 && secParsed[0]?.children ? secParsed[0].children : secParsed;
      const usmNames = ['msgAuthoritativeEngineID', 'msgAuthoritativeEngineBoots', 'msgAuthoritativeEngineTime', 'msgUserName', 'msgAuthenticationParameters', 'msgPrivacyParameters'];
      usmParams.forEach((e, i) => {
        const name = usmNames[i] ?? `USM Parameter ${i}`;
        let display: string;
        if (i === 1 || i === 2) display = `${decodeUint(e.data)}`;
        else if (i === 3) { userName = bytesToString(e.data); display = userName; }
        else display = bytesToHex(e.data);
        addField(fields, name, display, display, e.offset, e.length);
      });
    }
    const msgDataElem = children[3];
    if (msgDataElem) {
      if (msgDataElem.tagClass === 0 && msgDataElem.tagNumber === 4) {
        // Encrypted ScopedPDU (OCTET STRING).
        addField(fields, 'msgData (Encrypted ScopedPDU)', bytesToHex(msgDataElem.data), `${bytesToHex(msgDataElem.data)} (encrypted)`, msgDataElem.offset, msgDataElem.length);
        summary = `SNMPv3 USM: User ${userName || '(unknown)'}, msgID ${msgId}, Encrypted ScopedPDU`;
      } else if (msgDataElem.children && msgDataElem.children.length >= 3) {
        const sc0 = msgDataElem.children[0];
        const sc1 = msgDataElem.children[1];
        const innerPdu = msgDataElem.children[2];
        if (sc0 && sc1) {
          const contextEngineId = bytesToHex(sc0.data);
          const contextName = bytesToString(sc1.data);
          addField(fields, 'contextEngineID', contextEngineId, contextEngineId, sc0.offset, sc0.length);
          addField(fields, 'contextName', contextName, contextName.length > 0 ? contextName : '(empty)', sc1.offset, sc1.length);
        }
        if (innerPdu && innerPdu.tagClass === 2 && innerPdu.isConstructed) {
          const pduTypeName = SNMP_PDU_TYPES[innerPdu.tagNumber] ?? `PDU [${innerPdu.tagNumber}]`;
          const pduChildren: ParsedField[] = [];
          decodePduBody(innerPdu, pduChildren, false);
          addField(fields, `ScopedPDU Inner PDU: ${pduTypeName}`, pduTypeName, pduTypeName, innerPdu.offset, innerPdu.length, pduChildren);
          summary = `SNMPv3 USM: User ${userName || '(unknown)'}, msgID ${msgId}, ${pduTypeName}`;
        } else {
          summary = `SNMPv3 USM: User ${userName || '(unknown)'}, msgID ${msgId}`;
        }
      }
    } else {
      summary = `SNMPv3 USM: User ${userName || '(unknown)'}, msgID ${msgId}`;
    }
  } else if (vNum === 0 || vNum === 1) {
    // ---------------- SNMPv1 (0) / SNMPv2c (1) ----------------
    docKey = vNum === 0 ? 'cd_feature_snmpv1_message' : 'cd_feature_snmpv2c_message';
    const children = root.children;
    const communityElem = children[1];
    const community = communityElem && typeof communityElem.value === 'string' ? communityElem.value : bytesToHex(communityElem?.data ?? new Uint8Array(0));
    const pduElem = children[2];
    if (pduElem) {
      const pduTypeName = SNMP_PDU_TYPES[pduElem.tagNumber] ?? `PDU [${pduElem.tagNumber}]`;
      const pduChildren: ParsedField[] = [];
      decodePduBody(pduElem, pduChildren, pduElem.tagNumber === 4);
      addField(fields, pduTypeName, pduTypeName, pduTypeName, pduElem.offset, pduElem.length, pduChildren);
      const reqField = pduChildren.find((f) => f.name === 'Request-ID');
      const summaryExtra = reqField ? `, ReqID: ${String(reqField.value)}` : '';
      // summary uses double quotes around the community string on purpose.
      summary = `${versionDisplay}, Community: ${dq(community)}, ${pduTypeName}${summaryExtra}`;
    } else {
      summary = `${versionDisplay}, Community: ${dq(community)}`;
    }
    addField(fields, 'Version', vNum, versionDisplay, versionElem.offset, versionElem.length);
    if (communityElem) {
      addField(fields, 'Community', community, dq(community), communityElem.offset, communityElem.length);
    }
  } else {
    summary = `SNMP (${versionDisplay})`;
  }

  // Full ASN.1 tree as a rich structured field.
  fields.push(convertASN1ToFields(root, 'SNMP Message (ASN.1)'));

  context.metadata['snmp'] = { version: vNum };
  return {
    id: `snmp_${startOffset}`,
    protocol: 'SNMP',
    layerCategory: 'Application',
    summary,
    headerLength: raw.length,
    offset: startOffset,
    length: raw.length,
    fields,
    payload: null,
    nextProtocol: null as ProtocolRef | null,
    docKey,
    color: '#059669',
  };
}

/** Double-quote helper (keeps the generated file free of raw quote chars). */
function dq(text: string): string {
  return `'${text}'`;
}

// Register SNMP (UDP 161 agent, 162 traps, 10161/10162 secure).
registry.register('SNMP', parseSNMP, ['snmpv1', 'snmpv2c', 'snmpv3', 'simple network management protocol']);
registry.registerUdpPort(161, 'SNMP');
registry.registerUdpPort(162, 'SNMP'); // SNMP Trap
registry.registerUdpPort(10161, 'SNMP');
registry.registerUdpPort(10162, 'SNMP');