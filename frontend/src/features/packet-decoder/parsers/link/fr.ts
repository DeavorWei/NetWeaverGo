// frontend/src/features/packet-decoder/parsers/link/fr.ts
/**
 * Frame Relay (Q.922 / RFC 1490 / RFC 2427) parser - Phase 3C.
 *
 * Covers 2/3/4-octet extended Q.922 addressing (EA bit 0 of every address
 * octet), Cisco EtherType encapsulation, RFC 2427 NLPID encapsulation
 * (including SNAP with the 00:80:c2 bridged OUI) and both LMI flavours
 * (ITU Q.933 Annex A 0x08 and Cisco 0x09) with Report Type / Keep Alive /
 * PVC Status information elements.
 */
import type { ParsedField, ParsedLayer, ParseContext, ProtocolRef } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, toHex } from '../../engine/utils';

/** NLPID (Network Level Protocol Identifier) names per RFC 2427 / Q.933. */
export const NLPID_NAMES: Record<number, string> = {
  0x00: 'Null Network Layer / Inactive',
  0x08: 'Q.933 Annex A LMI Call Control',
  0x09: 'Cisco LMI',
  0x80: 'SNAP Encapsulation (RFC 2427)',
  0x81: 'ISO 8473 CLNP',
  0x82: 'ISO 9542 ES-IS',
  0x83: 'ISO 10589 IS-IS',
  0x8e: 'IPv6',
  0xcc: 'IPv4',
  0xcf: 'PPP (RFC 2427)',
};

/** EtherType subset for Cisco encapsulation and SNAP PIDs. */
const ETHER_TYPE_NAMES: Record<number, string> = {
  0x0800: 'IPv4',
  0x0806: 'ARP',
  0x8035: 'RARP',
  0x809b: 'AppleTalk (EtherTalk)',
  0x8100: '802.1Q VLAN',
  0x86dd: 'IPv6',
  0x8808: 'MAC Control (PAUSE/LACP)',
  0x8809: 'Slow Protocols (LACP/EFM OAM)',
  0x8847: 'MPLS Unicast',
  0x8848: 'MPLS Multicast',
  0x8863: 'PPPoE Discovery',
  0x8864: 'PPPoE Session',
  0x88cc: 'LLDP',
  0x888e: 'EAPOL',
  0x8902: 'CFM OAM',
};

function etherTypeName(etype: number): string {
  const name = ETHER_TYPE_NAMES[etype];
  return name ? `${name} (${toHex(etype, 4)})` : toHex(etype, 4);
}

/** Bit-field child helper (MSB-0 bit numbering). */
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

interface LmiVariant {
  q933: boolean;
}

/**
 * Decode an LMI message body (ITU Q.933 Annex A with NLPID 0x08, or Cisco
 * LMI with NLPID 0x09): Message Type plus Report Type / Keep Alive /
 * PVC Status information elements.
 */
function parseLmiBody(reader: PacketReader, fields: ParsedField[], variant: LmiVariant): void {
  const q933 = variant.q933;
  // Q.933 Annex A carries a one-octet Call Reference before the message type.
  if (q933 && reader.remaining > 0) {
    const callRefOffset = reader.absoluteOffset;
    const callRef = reader.readUint8();
    fields.push({
      name: 'Call Reference',
      value: callRef,
      displayValue: toHex(callRef, 2),
      description: 'Q.933 Call Reference (usually 0x00 for LMI)',
      offset: callRefOffset,
      length: 1,
    });
  }

  if (reader.remaining === 0) return;
  const msgTypeOffset = reader.absoluteOffset;
  const msgType = reader.readUint8();
  const msgTypeName = msgType === 0x75 ? 'STATUS' : msgType === 0x7d ? 'STATUS ENQUIRY' : toHex(msgType, 2);
  fields.push({
    name: 'LMI Message Type',
    value: msgType,
    displayValue: `${msgTypeName} (${toHex(msgType, 2)})`,
    description: q933 ? 'Q.933 Annex A message type' : 'Cisco LMI message type',
    offset: msgTypeOffset,
    length: 1,
  });

  // Information elements: Identifier (1B) + Length (1B) + data.
  while (reader.remaining >= 2) {
    const ieStart = reader.absoluteOffset;
    const ieId = reader.readUint8();
    const ieLen = reader.readUint8();
    if (ieLen > reader.remaining) {
      fields.push({
        name: `LMI IE ${toHex(ieId, 2)} (malformed)`,
        value: ieLen,
        displayValue: `IE length ${ieLen} exceeds remaining ${reader.remaining} bytes`,
        offset: ieStart,
        length: 2,
        isError: true,
        tags: ['Malformed'],
      });
      break;
    }
    const sub = reader.createSubReader(ieLen);
    const children: ParsedField[] = [
      { name: 'IE Identifier', value: ieId, displayValue: toHex(ieId, 2), offset: ieStart, length: 1 },
      { name: 'IE Length', value: ieLen, displayValue: `${ieLen} bytes`, offset: ieStart + 1, length: 1 },
    ];

    if (ieId === 0x01 && sub.remaining >= 1) {
      const report = sub.readUint8();
      const reportName = report === 0 ? 'Full Status Message' : report === 1 ? 'Link Integrity Verification Only (partial)' : 'Single PVC Asynchronous Status';
      children.push({ name: 'Report Type', value: report, displayValue: `${report} (${reportName})`, offset: ieStart + 2, length: 1 });
    } else if (ieId === 0x03 && sub.remaining >= 2) {
      // Keep Alive / Link Integrity Verification: Q.933 uses 1+1 octet
      // sequence numbers, Cisco LMI uses 2+2 octets.
      if (q933) {
        const tx = sub.readUint8();
        const rx = sub.readUint8();
        children.push({ name: 'TX Sequence Number (send)', value: tx, displayValue: `${tx}`, offset: ieStart + 2, length: 1 });
        children.push({ name: 'RX Sequence Number (received)', value: rx, displayValue: `${rx}`, offset: ieStart + 3, length: 1 });
      } else if (sub.remaining >= 4) {
        const tx = sub.readUint16();
        const rx = sub.readUint16();
        children.push({ name: 'TX Sequence Number (send)', value: tx, displayValue: `${tx}`, offset: ieStart + 2, length: 2 });
        children.push({ name: 'RX Sequence Number (received)', value: rx, displayValue: `${rx}`, offset: ieStart + 4, length: 2 });
      }
    } else if (ieId === 0x07 && sub.remaining >= 3) {
      // PVC Status: DLCI (2 octets, 10-bit) + Status octet.
      const dlciB0 = sub.readUint8();
      const dlciB1 = sub.readUint8();
      const dlci = (((dlciB0 & 0xfc) << 2) | ((dlciB1 & 0xf0) >> 4)) >>> 0;
      const status = sub.readUint8();
      const statusBits: string[] = [];
      if (q933) {
        if ((status & 0x01) !== 0) statusBits.push('New');
        if ((status & 0x02) !== 0) statusBits.push('Deleted');
        if ((status & 0x04) !== 0) statusBits.push('Active');
      } else {
        if ((status & 0x02) !== 0) statusBits.push('Active');
        if ((status & 0x04) !== 0) statusBits.push('New');
      }
      children.push({ name: 'PVC DLCI', value: dlci, displayValue: `${dlci} (${toHex(dlci, 3)})`, offset: ieStart + 2, length: 2 });
      children.push({
        name: 'PVC Status',
        value: status,
        displayValue: `${statusBits.length > 0 ? statusBits.join(', ') : 'Inactive / Not Reported'} (${toHex(status, 2)})`,
        description: q933 ? 'Q.933 Annex A: bit0 New, bit1 Deleted, bit2 Active' : 'Cisco LMI: bit1 Active, bit2 New',
        offset: ieStart + 4,
        length: 1,
      });
    } else if (sub.remaining > 0) {
      const rest = sub.readRemaining();
      children.push({ name: 'IE Data', value: rest, displayValue: bytesToHex(rest), offset: ieStart + 2, length: rest.length });
    }

    fields.push({
      name: `LMI IE: ${ieId === 0x01 ? 'Report Type' : ieId === 0x03 ? 'Keep Alive / Link Integrity' : ieId === 0x07 ? 'PVC Status' : toHex(ieId, 2)}`,
      value: ieId,
      displayValue: `${ieLen + 2} bytes`,
      offset: ieStart,
      length: ieLen + 2,
      children,
    });
  }
}

/**
 * Frame Relay parser. Registered as `fr` (DLT 107 dispatches here).
 */
export function parseFrameRelay(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 3) return null;
  const startOffset = reader.absoluteOffset;
  const fields: ParsedField[] = [];

  // ----------------------------------------------------------------
  // Q.922 address field: EA bit (bit 0, LSB) of every octet marks the
  // final octet. 2-octet => 10-bit DLCI, 3-octet => 16-bit, 4-octet => 23-bit.
  // ----------------------------------------------------------------
  const addrStart = startOffset;
  const octets: number[] = [];
  for (let i = 0; i < 4 && reader.remaining > 0; i++) {
    const octet = reader.readUint8();
    octets.push(octet);
    if ((octet & 0x01) === 1) break;
  }
  const addrLen = octets.length;
  const o0 = octets[0] ?? 0;
  const o1 = octets[1] ?? 0;
  const o2 = octets[2] ?? 0;
  const o3 = octets[3] ?? 0;
  const final = octets[addrLen - 1] ?? 0;
  const addressTruncated = addrLen < 2 || (final & 0x01) !== 1;

  let dlci = 0;
  if (addrLen === 2) {
    dlci = ((o0 & 0xfc) << 2) | ((o1 & 0xf0) >> 4);
  } else if (addrLen === 3) {
    dlci = ((o0 & 0xfc) << 8) | ((o1 & 0xfc) << 2) | ((o2 & 0xf0) >> 4);
  } else if (addrLen === 4) {
    dlci =
      ((o0 & 0xfc) << 15) |
      ((o1 & 0xfe) << 9) |
      ((o2 & 0xfc) << 2) |
      ((o3 & 0xf0) >> 4);
  }
  dlci = dlci >>> 0;

  const cr = (o0 >> 1) & 0x01;
  const ea0 = o0 & 0x01;
  const fecn = (final >> 3) & 0x01;
  const becn = (final >> 2) & 0x01;
  const de = (final >> 1) & 0x01;
  const eaLast = final & 0x01;

  const addrChildren: ParsedField[] = [
    bitField('DLCI (high 6 bits)', (o0 >> 2) & 0x3f, `${(o0 >> 2) & 0x3f}`, addrStart, 1, 0, 6),
    bitField('CR (Command/Response)', cr, cr === 0 ? '0 (Command)' : '1 (Response)', addrStart, 1, 6, 1),
    bitField('EA0 (Extended Address)', ea0, ea0 === 0 ? '0 (more address octets follow)' : '1 (end of address)', addrStart, 1, 7, 1),
  ];
  // Middle octets contribute DLCI bits only (EA bit 0 = 0).
  for (let i = 1; i < addrLen - 1; i++) {
    const mid = octets[i] ?? 0;
    const bits = i === 1 && addrLen === 4 ? 7 : 6;
    const mask = bits === 7 ? 0xfe : 0xfc;
    // FIX: the 6-bit middle octets (Q.922 bits 1-2) contribute the DLCI bits
    // starting at bit 2, so they shift right by 2 - only the 7-bit octet
    // (bits 0-6) shifts right by 1.
    const value = mask === 0xfc ? (mid & mask) >> 2 : (mid & mask) >> 1;
    addrChildren.push(
      bitField(`DLCI (extended octet ${i}, ${bits} bits)`, value, `${value} (${toHex(mid, 2)})`, addrStart + i, 1, 0, bits),
      bitField(`EA${i} (Extended Address)`, 0, '0 (more address octets follow)', addrStart + i, 1, 7, 1),
    );
  }
  const lastIdx = addrLen - 1;
  addrChildren.push(bitField('DLCI (low 4 bits)', (final >> 4) & 0x0f, `${(final >> 4) & 0x0f}`, addrStart + lastIdx, 1, 0, 4));
  if (addrLen === 2) {
    addrChildren.push(bitField('FECN', fecn, fecn === 0 ? '0 (no congestion)' : '1 (congestion experienced)', addrStart + 1, 1, 4, 1));
    addrChildren.push(bitField('BECN', becn, becn === 0 ? '0 (no congestion)' : '1 (congestion experienced)', addrStart + 1, 1, 5, 1));
    addrChildren.push(bitField('DE (Discard Eligibility)', de, de === 0 ? '0 (normal priority)' : '1 (discard eligible)', addrStart + 1, 1, 6, 1));
  } else {
    addrChildren.push(bitField('FECN', fecn, `${fecn}`, addrStart + lastIdx, 1, 4, 1));
    addrChildren.push(bitField('BECN', becn, `${becn}`, addrStart + lastIdx, 1, 5, 1));
    addrChildren.push(bitField('DE (Discard Eligibility)', de, `${de}`, addrStart + lastIdx, 1, 6, 1));
  }
  addrChildren.push(bitField(`EA${lastIdx} (Extended Address)`, eaLast, '1 (end of address)', addrStart + lastIdx, 1, 7, 1));

  fields.push({
    name: 'Q.922 Address',
    value: dlci,
    displayValue: `DLCI: ${dlci} (${toHex(dlci, 4)}), ${addrLen}-octet extended address`,
    description: `Q.922 address field: ${addrLen === 2 ? '10-bit' : addrLen === 3 ? '16-bit' : '23-bit'} DLCI, EA bit terminates the field`,
    offset: addrStart,
    length: addrLen,
    isError: addressTruncated,
    tags: addressTruncated ? ['Truncated'] : undefined,
    children: addrChildren,
  });

  // ----------------------------------------------------------------
  // Payload discrimination: Cisco EtherType vs RFC 2427 (UI/NLPID) vs LMI.
  // ----------------------------------------------------------------
  let next: ProtocolRef | string | null = null;
  let nlpidName = '';
  let lmiKind = '';

  if (reader.remaining === 0) {
    fields.push({
      name: 'Truncated',
      value: 0,
      displayValue: 'No payload after Q.922 address',
      offset: reader.absoluteOffset,
      length: 0,
      isError: true,
      tags: ['Truncated'],
    });
  } else {
    const first = reader.readUint8();
    if (first !== 0x03 && first !== 0x00) {
      // Cisco Frame Relay encapsulation: 2-byte EtherType straight after
      // the Q.922 address (no UI / NLPID bytes).
      const etypeOffset = reader.absoluteOffset - 1;
      const low = reader.remaining > 0 ? reader.readUint8() : 0;
      const etype = ((first << 8) | low) >>> 0;
      const etypeLen = reader.absoluteOffset - etypeOffset;
      fields.push({
        name: 'Cisco EtherType',
        value: etype,
        displayValue: etherTypeName(etype),
        description: 'Cisco Frame Relay encapsulation: protocol type follows the address directly',
        offset: etypeOffset,
        length: etypeLen,
        isError: etypeLen < 2,
        tags: etypeLen < 2 ? ['Truncated'] : undefined,
      });
      next = { ns: 'ethertype', value: etype };
      lmiKind = `Cisco encaps (${etherTypeName(etype)})`;
    } else {
      // RFC 2427: 0x03 UI, optional 0x00 pad, then NLPID.
      if (first === 0x00) {
        const padOffset = reader.absoluteOffset - 1;
        fields.push({ name: 'Pad', value: 0, displayValue: '0x00 (alignment pad)', offset: padOffset, length: 1 });
        if (reader.remaining > 0 && reader.peekUint8() !== 0x03) {
          // Not the expected UI byte: fall back to Cisco EtherType after pad.
          const etypeOffset = reader.absoluteOffset;
          const etype = reader.readUint16() >>> 0;
          fields.push({
            name: 'Cisco EtherType',
            value: etype,
            displayValue: etherTypeName(etype),
            offset: etypeOffset,
            length: 2,
          });
          next = { ns: 'ethertype', value: etype };
          lmiKind = `Cisco encaps after pad (${etherTypeName(etype)})`;
        }
      }
      if (next === null && reader.remaining > 0 && (first === 0x03 || reader.peekUint8() === 0x03)) {
        if (first === 0x03) {
          // first was consumed as the UI byte.
          fields.push({
            name: 'Control',
            value: 0x03,
            displayValue: '0x03 (Unnumbered Information)',
            description: 'Frame Relay UI control field (RFC 2427)',
            offset: reader.absoluteOffset - 1,
            length: 1,
          });
        } else {
          const ctrl = reader.readUint8();
          fields.push({
            name: 'Control',
            value: ctrl,
            displayValue: ctrl === 0x03 ? '0x03 (Unnumbered Information)' : toHex(ctrl, 2),
            offset: reader.absoluteOffset - 1,
            length: 1,
          });
        }
        // Optional single 0x00 pad byte before the NLPID.
        if (reader.remaining > 0 && reader.peekUint8() === 0x00) {
          const padOffset = reader.absoluteOffset;
          reader.skip(1);
          fields.push({ name: 'Pad', value: 0, displayValue: '0x00 (alignment pad)', offset: padOffset, length: 1 });
        }
        if (reader.remaining > 0) {
          const nlpidOffset = reader.absoluteOffset;
          const nlpid = reader.readUint8();
          nlpidName = NLPID_NAMES[nlpid] ?? `Unknown NLPID (${toHex(nlpid, 2)})`;
          fields.push({
            name: 'NLPID',
            value: nlpid,
            displayValue: `${toHex(nlpid, 2)} (${nlpidName})`,
            offset: nlpidOffset,
            length: 1,
          });
          switch (nlpid) {
            case 0xcc:
              next = { ns: 'ethertype', value: 0x0800 };
              break;
            case 0x8e:
              next = { ns: 'ethertype', value: 0x86dd };
              break;
            case 0x83:
              next = 'isis';
              break;
            case 0xcf:
              next = 'ppp';
              break;
            case 0x08:
              parseLmiBody(reader, fields, { q933: true });
              lmiKind = 'Q.933 Annex A LMI';
              break;
            case 0x09:
              parseLmiBody(reader, fields, { q933: false });
              lmiKind = 'Cisco LMI';
              break;
            case 0x80: {
              // SNAP encapsulation: 3-byte OUI + 2-byte PID.
              if (reader.remaining >= 5) {
                const ouiOffset = reader.absoluteOffset;
                const ouiBytes = reader.readBytes(3);
                const oui = bytesToHex(ouiBytes);
                const pidOffset = reader.absoluteOffset;
                const pid = reader.readUint16();
                fields.push({
                  name: 'SNAP OUI',
                  value: oui,
                  displayValue: `${oui.slice(0, 2)}:${oui.slice(2, 4)}:${oui.slice(4, 6)}`,
                  offset: ouiOffset,
                  length: 3,
                });
                if (oui === '000000') {
                  fields.push({
                    name: 'SNAP PID (EtherType)',
                    value: pid,
                    displayValue: etherTypeName(pid),
                    offset: pidOffset,
                    length: 2,
                  });
                  next = { ns: 'ethertype', value: pid };
                } else if (oui === '0080c2') {
                  // IEEE 802.1 bridged protocol (00:80:c2), PID 0x0001 /
                  // 0x0007 carry bridged Ethernet (0x0007 has a 2-byte pad).
                  const isBridgedEthernet = pid === 0x0001 || pid === 0x0007;
                  fields.push({
                    name: 'SNAP PID (Bridged)',
                    value: pid,
                    displayValue: isBridgedEthernet ? `Bridged Ethernet (${toHex(pid, 4)})` : `Bridged non-Ethernet (${toHex(pid, 4)})`,
                    offset: pidOffset,
                    length: 2,
                  });
                  if (isBridgedEthernet) {
                    if (pid === 0x0007 && reader.remaining >= 2 && reader.peekUint16() === 0x0000) {
                      const padOffset = reader.absoluteOffset;
                      reader.skip(2);
                      fields.push({ name: 'Pad', value: 0, displayValue: '0x0000 (bridged frame pad)', offset: padOffset, length: 2 });
                    }
                    next = 'ethernet';
                    lmiKind = 'SNAP bridged Ethernet';
                  }
                } else {
                  fields.push({
                    name: 'SNAP PID',
                    value: pid,
                    displayValue: toHex(pid, 4),
                    offset: pidOffset,
                    length: 2,
                  });
                }
              } else {
                fields.push({
                  name: 'SNAP (truncated)',
                  value: 0,
                  displayValue: 'SNAP header truncated',
                  offset: reader.absoluteOffset,
                  length: reader.remaining,
                  isError: true,
                  tags: ['Truncated'],
                });
              }
              break;
            }
            default:
              break;
          }
        }
      }
    }
  }

  const headerLength = reader.absoluteOffset - startOffset;
  const payloadOffset = reader.absoluteOffset;
  const payload = reader.readRemaining();

  context.l2Protocol = 'fr';

  const warnings: string[] = [];
  if (addressTruncated) warnings.push('Q.922 address field truncated (no EA=1 terminator)');
  if (reader.truncated) warnings.push('Frame Relay header truncated');

  const summaryBits: string[] = [];
  summaryBits.push(`DLCI: ${dlci} (${addrLen}-octet Q.922 address)`);
  if (lmiKind !== '') summaryBits.push(lmiKind);
  else if (nlpidName !== '') summaryBits.push(`NLPID: ${nlpidName.split(' ')[0]}`);
  if (de === 1) summaryBits.push('DE');
  if (fecn === 1) summaryBits.push('FECN');
  if (becn === 1) summaryBits.push('BECN');

  return {
    id: `layer_fr_${startOffset}`,
    protocol: 'Frame Relay',
    layerCategory: 'Link',
    summary: `Frame Relay: ${summaryBits.join(', ')}`,
    headerLength,
    offset: startOffset,
    length: headerLength + payload.length,
    fields,
    payload,
    payloadOffset,
    nextProtocol: next,
    docKey: 'cd_feature_fr_message',
    color: '#0ea5e9',
    truncated: warnings.length > 0 ? true : undefined,
    warnings: warnings.length > 0 ? warnings : undefined,
  };
}

// Register the Frame Relay parser (DLT 107 is pre-mapped to `fr` by the engine).
registry.register('fr', parseFrameRelay, ['frame-relay', 'framerelay', 'q922', 'rfc1490', 'rfc2427']);
