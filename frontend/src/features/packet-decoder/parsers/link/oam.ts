// frontend/src/features/packet-decoder/parsers/link/oam.ts
/**
 * Ethernet OAM parser - Phase 3C: EFM OAM (IEEE 802.3ah, EtherType
 * 0x8809 slow-protocols subtype 3) and CFM OAM (IEEE 802.1ag / ITU-T
 * Y.1731, EtherType 0x8902).
 *
 * EFM vs CFM is disambiguated from `context.etherType` first (fixes the
 * legacy byte-0 === 0x03 misrouting of CFM PDUs); R-APS (opcode 40) is
 * delegated to the ERPS parser via a forked reader with zero duplicated
 * fields. CFM strictly honours `First TLV Offset` before the TLV loop.
 */
import type { ParsedField, ParsedLayer, ParseContext } from '../../engine/types';
import { PacketReader } from "../../engine/PacketReader";
import { registry } from "../../engine/registry";
import { bytesToHex, bytesToIPv4, bytesToIPv6, bytesToMac, bytesToString, toHex } from "../../engine/utils";

/** CFM / Y.1731 opcodes. */
export const CFM_OPCODES: Record<number, string> = {
  1: 'CCM (Continuity Check Message)',
  2: 'LBR (Loopback Reply)',
  3: 'LBM (Loopback Message)',
  4: 'LTR (Linktrace Reply)',
  5: 'LTM (Linktrace Message)',
  33: 'AIS (Alarm Indication Signal)',
  35: 'LCK (Locked Signal)',
  37: 'TST (Test Signal)',
  39: 'APS (Automatic Protection Switching)',
  40: 'R-APS (ERPS Ring Protection, G.8032)',
  41: 'MCC (Maintenance Communication Channel)',
  42: 'LMR (Loss Measurement Reply)',
  43: 'LMM (Loss Measurement Message)',
  45: '1DM (One-way Delay Measurement)',
  46: 'DMR (Delay Measurement Reply)',
  47: 'DMM (Delay Measurement Message)',
  55: 'SLM (Synthetic Loss Measurement Message)',
  54: 'SLR (Synthetic Loss Measurement Reply)',
};

/** EFM OAMPDU codes (IEEE 802.3ah Clause 57). */
export const EFM_CODES: Record<number, string> = {
  0x00: 'Information OAMPDU',
  0x01: 'Event Notification OAMPDU',
  0x02: 'Variable Request OAMPDU',
  0x03: 'Variable Response OAMPDU',
  0x04: 'Loopback Control OAMPDU',
  0xfe: 'Organization Specific OAMPDU',
};

const CCM_PERIODS: Record<number, string> = {
  0: 'Invalid (0)',
  1: '3.33 ms (300 fps)',
  2: '10 ms (100 fps)',
  3: '100 ms (10 fps)',
  4: '1 second (1 fps)',
  5: '10 seconds',
  6: '1 minute',
  7: '10 minutes',
};

const AIS_PERIODS: Record<number, string> = {
  // AIS/LCK Flags bits 1-3 (3 bits): 100 = 1 second, 110 = 1 minute.
  4: '1 second',
  6: '1 minute',
};

const EFM_EVENT_NAMES: Record<number, string> = {
  1: 'Errored Symbol Period Event TLV',
  2: 'Errored Frame Event TLV',
  3: 'Errored Frame Period Event TLV',
  4: 'Errored Frame Seconds Summary Event TLV',
};

const CFM_TLV_NAMES: Record<number, string> = {
  1: 'Sender ID TLV',
  2: 'Port Status TLV',
  3: 'Data TLV',
  4: 'Interface Status TLV',
  5: 'Reply Ingress TLV',
  6: 'Reply Egress TLV',
  7: 'LTM Egress Identifier TLV',
  8: 'LTR Egress Identifier TLV',
  31: 'Organization Specific TLV',
  32: 'Test TLV',
};

const RELAY_ACTIONS: Record<number, string> = {
  1: 'RlyHit (the LTM target MEP received it)',
  2: 'RlyFwd (forwarded towards the target MAC)',
  3: 'RlyBack (forwarded back towards the initiator)',
};

/** EFM OAM Configuration bit names (IEEE 802.3ah / Huawei doc order). */
const EFM_OAM_CONFIG_BITS: { name: string; bit: number }[] = [
  { name: 'OAM Mode (1 = Active)', bit: 0 },
  { name: 'Unidirectional', bit: 1 },
  { name: 'Loopback', bit: 2 },
  { name: 'Link Events', bit: 3 },
  { name: 'Variable Retrieval', bit: 4 },
];

/** EFM DTE State Parser Action / Multiplexer Action values (low bits). */
const EFM_PARSER_ACTIONS: Record<number, string> = {
  0: 'Forward non-OAMPDUs to higher sublayer',
  1: 'Loopback non-OAMPDUs',
  2: 'Discard non-OAMPDUs',
};

const EFM_MUX_ACTIONS: Record<number, string> = {
  0: 'Forward non-OAMPDUs to lower sublayer',
  1: 'Discard non-OAMPDUs',
};

/** Organization Specific TLV (Info/Event) body: OUI (3B) + vendor data. */
function parseEfmOrgSpecificTlvBody(sub: PacketReader, fields: ParsedField[]): void {
  if (sub.remaining >= 3) {
    const ouiOffset = sub.absoluteOffset;
    const ouiBytes = sub.readBytes(3);
    const oui = bytesToHex(ouiBytes);
    fields.push({ name: 'Organizationally Unique Identifier (OUI)', value: oui, displayValue: oui.slice(0, 2) + ':' + oui.slice(2, 4) + ':' + oui.slice(4, 6), offset: ouiOffset, length: 3 });
  }
  if (sub.remaining > 0) {
    const off = sub.absoluteOffset;
    const data = sub.readRemaining();
    fields.push({ name: 'Vendor Specific Data', value: data, displayValue: bytesToHex(data), offset: off, length: data.length });
  }
}

/** Parse one EFM Information TLV body (Local 0x01 / Remote 0x02). */
function parseEfmInfoTlvBody(sub: PacketReader, _tlvStart: number, tlvType: number, fields: ParsedField[]): void {
  if (tlvType === 0xfe) {
    // Organization Specific Information TLV: OUI + vendor data only.
    parseEfmOrgSpecificTlvBody(sub, fields);
    return;
  }
  const kindName = tlvType === 1 ? "Local" : tlvType === 2 ? "Remote" : "Unknown";
  if (sub.remaining >= 1) {
    const versionOffset = sub.absoluteOffset;
    const version = sub.readUint8();
    fields.push({ name: 'OAM Version', value: version, displayValue: toHex(version, 2), description: 'IEEE 802.3ah OAM version (0x00 or 0x11)', offset: versionOffset, length: 1 });
  }
  if (sub.remaining >= 2) {
    const revOffset = sub.absoluteOffset;
    const revision = sub.readUint16();
    fields.push({ name: 'Revision', value: revision, displayValue: String(revision) + ' (' + toHex(revision, 4) + ')', offset: revOffset, length: 2 });
  }
  if (sub.remaining >= 1) {
    const stateOffset = sub.absoluteOffset;
    const state = sub.readUint8();
    const parserAction = state & 0x03;
    const muxAction = (state >> 2) & 0x01;
    const parserName = EFM_PARSER_ACTIONS[parserAction] ?? `Reserved (${parserAction})`;
    const muxName = EFM_MUX_ACTIONS[muxAction] ?? `Reserved (${muxAction})`;
    fields.push({
      name: 'DTE State',
      value: state,
      displayValue: `Parser Action: ${parserName}, Multiplexer Action: ${muxName} (${toHex(state, 2)})`,
      offset: stateOffset,
      length: 1,
      children: [
        { name: 'Parser Action', value: parserAction, displayValue: `${parserAction} (${parserName})`, offset: stateOffset, length: 1, bitOffset: 6, bitLength: 2 },
        { name: 'Multiplexer Action', value: muxAction, displayValue: `${muxAction} (${muxName})`, offset: stateOffset, length: 1, bitOffset: 5, bitLength: 1 },
        { name: 'Reserved', value: (state >> 3) & 0x1f, displayValue: String((state >> 3) & 0x1f), offset: stateOffset, length: 1, bitOffset: 0, bitLength: 5 },
      ],
    });
  }
  if (sub.remaining >= 1) {
    const cfgOffset = sub.absoluteOffset;
    const config = sub.readUint8();
    fields.push({
      name: 'OAM Configuration',
      value: config,
      displayValue: toHex(config, 2) + ' (' + EFM_OAM_CONFIG_BITS.map((b) => `${b.name}: ${(config >> b.bit) & 1}`).join(', ') + ')',
      offset: cfgOffset,
      length: 1,
      children: EFM_OAM_CONFIG_BITS.map((b) => ({
        name: b.name,
        value: (config >> b.bit) & 1,
        displayValue: String((config >> b.bit) & 1),
        offset: cfgOffset,
        length: 1,
        bitOffset: 7 - b.bit,
        bitLength: 1,
      })),
    });
  }
  if (sub.remaining >= 2) {
    const pduCfgOffset = sub.absoluteOffset;
    const pduConfig = sub.readUint16();
    fields.push({ name: 'OAMPDU Configuration (Max PDU Size)', value: pduConfig, displayValue: pduConfig + ' bytes', offset: pduCfgOffset, length: 2 });
  }
  if (sub.remaining >= 3) {
    const ouiOffset = sub.absoluteOffset;
    const ouiBytes = sub.readBytes(3);
    const oui = bytesToHex(ouiBytes);
    fields.push({ name: 'OUI', value: oui, displayValue: oui.slice(0, 2) + ':' + oui.slice(2, 4) + ':' + oui.slice(4, 6), offset: ouiOffset, length: 3 });
  }
  if (sub.remaining >= 4) {
    const vsiOffset = sub.absoluteOffset;
    const vsi = sub.readBytes(4);
    fields.push({ name: 'Vendor Specific Info', value: vsi, displayValue: bytesToHex(vsi), offset: vsiOffset, length: 4 });
  }
  if (sub.remaining > 0) {
    const rest = sub.readRemaining();
    fields.push({
      name: kindName + ' Information (remaining bytes)',
      value: rest,
      displayValue: bytesToHex(rest),
      offset: sub.absoluteOffset - rest.length,
      length: rest.length,
    });
  }
}

/** Parse one EFM Event Notification TLV body (types 1-4, 0xFE). */
function parseEfmEventTlvBody(sub: PacketReader, _tlvStart: number, tlvType: number, fields: ParsedField[]): void {
  if (tlvType === 0xfe) {
    // Organization Specific Event TLV: OUI + vendor data only (no timestamp).
    parseEfmOrgSpecificTlvBody(sub, fields);
    return;
  }
  if (sub.remaining >= 2) {
    const tsOffset = sub.absoluteOffset;
    const timestamp = sub.readUint16();
    fields.push({ name: 'Event Time Stamp', value: timestamp, displayValue: timestamp + ' (100 ms units)', offset: tsOffset, length: 2 });
  }

  // Field widths from IEEE 802.3ah Table 57-11 (and cd_feature_eth-oam_efm).
  // Type 1: Window 8 / Threshold 8 / Errors 8; Type 2: 2 / 4 / 4;
  // Type 3: 4 / 4 / 4; Type 4: 2 / 2 / 2. Error Running Total is 8 octets,
  // Event Running Total is 4 octets for every event type.
  const readUnsigned = (name: string, width: number, unit: string): void => {
    if (sub.remaining < width) return;
    const off = sub.absoluteOffset;
    let value: bigint | number;
    if (width === 8) value = sub.readUint64();
    else if (width === 4) value = sub.readUint32();
    else value = sub.readUint16();
    fields.push({ name, value, displayValue: `${String(value)}${unit ? ' ' + unit : ''}`, offset: off, length: width });
  };

  if (tlvType === 1) {
    readUnsigned('Errored Symbol Period Window', 8, 'symbols');
    readUnsigned('Errored Symbol Period Threshold', 8, 'symbols');
    readUnsigned('Errored Symbols', 8, 'symbols');
  } else if (tlvType === 2) {
    readUnsigned('Errored Frame Window', 2, 'x 100 ms');
    readUnsigned('Errored Frame Threshold', 4, 'frames');
    readUnsigned('Errored Frames', 4, 'frames');
  } else if (tlvType === 3) {
    readUnsigned('Errored Frame Period Window', 4, 'frames');
    readUnsigned('Errored Frame Period Threshold', 4, 'frames');
    readUnsigned('Errored Frames (period)', 4, 'frames');
  } else if (tlvType === 4) {
    readUnsigned('Errored Frame Seconds Summary Window', 2, 'x 100 ms');
    readUnsigned('Errored Frame Seconds Threshold', 2, 'seconds');
    readUnsigned('Errored Frame Seconds Summary', 2, 'seconds');
  }
  if (tlvType >= 1 && tlvType <= 4) {
    readUnsigned('Error Running Total', 8, '');
    readUnsigned('Event Running Total', 4, '');
  }
  if (sub.remaining > 0) {
    const rest = sub.readRemaining();
    fields.push({ name: "Event TLV (remaining bytes)", value: rest, displayValue: bytesToHex(rest), offset: sub.absoluteOffset - rest.length, length: rest.length });
  }
}

/** Generic EFM TLV walk used by Information / Event / Variable PDUs. */
function parseEfmTlvs(reader: PacketReader, fields: ParsedField[], eventMode: boolean): void {
  while (reader.remaining >= 2) {
    const tlvStart = reader.absoluteOffset;
    const tlvType = reader.peekUint8(0);
    if (tlvType === 0x00) {
      reader.skip(1);
      fields.push({ name: 'End of TLV Marker', value: 0, displayValue: '0x00 (End of EFM TLVs)', offset: tlvStart, length: 1 });
      break;
    }
    const tlvLen = reader.peekUint8(1);
    if (tlvLen < 2 || tlvLen > reader.remaining) {
      fields.push({
        name: 'Malformed EFM TLV',
        value: tlvType,
        displayValue: 'TLV length ' + tlvLen + ' exceeds remaining ' + reader.remaining + ' bytes',
        offset: tlvStart,
        length: reader.remaining,
        isError: true,
        tags: ['Malformed'],
      });
      break;
    }
    reader.skip(2);
    const sub = reader.createSubReader(tlvLen - 2);
    const children: ParsedField[] = [
      { name: 'Type', value: tlvType, displayValue: String(tlvType), offset: tlvStart, length: 1 },
      { name: 'Length', value: tlvLen, displayValue: tlvLen + ' bytes', offset: tlvStart + 1, length: 1 },
    ];

    if (eventMode) {
      parseEfmEventTlvBody(sub, tlvStart, tlvType, children);
    } else {
      parseEfmInfoTlvBody(sub, tlvStart, tlvType, children);
    }

    const tlvTitle = eventMode
      ? (EFM_EVENT_NAMES[tlvType] ?? (tlvType === 0xfe ? 'Organization Specific Event TLV' : 'Event TLV'))
      : (tlvType === 1 ? 'Local Information TLV' : tlvType === 2 ? 'Remote Information TLV' : tlvType === 0xfe ? 'Organization Specific Information TLV' : 'Information TLV');
    fields.push({
      name: tlvTitle,
      value: tlvType,
      displayValue: tlvLen + ' bytes',
      offset: tlvStart,
      length: tlvLen,
      children,
    });
  }
}

/** EFM OAM (IEEE 802.3ah) parser; `reader` sits at the subtype byte. */
function parseEfmOam(reader: PacketReader, context: ParseContext): ParsedLayer {
  const startOffset = reader.absoluteOffset;
  const fields: ParsedField[] = [];

  const subtypeOffset = reader.absoluteOffset;
  const subtype = reader.readUint8();
  fields.push({
    name: 'Slow Protocols Subtype',
    value: subtype,
    displayValue: toHex(subtype, 2) + (subtype === 0x03 ? ' (EFM OAM, IEEE 802.3ah)' : ' (non-EFM slow protocol)'),
    offset: subtypeOffset,
    length: 1,
  });

  // Flags (2 octets): Link Fault / Dying Gasp / Critical Event / local &
  // remote OAM discovery state.
  const flagsOffset = reader.absoluteOffset;
  const flagsAvail = Math.min(2, reader.remaining);
  const flags = reader.readUint16();
  const remoteStable = (flags >> 6) & 0x01;
  const remoteEval = (flags >> 5) & 0x01;
  const localStable = (flags >> 4) & 0x01;
  const localEval = (flags >> 3) & 0x01;
  const criticalEvent = (flags >> 2) & 0x01;
  const dyingGasp = (flags >> 1) & 0x01;
  const linkFault = (flags >> 0) & 0x01;
  fields.push({
    name: 'OAM Flags',
    value: flags,
    displayValue: toHex(flags, 4) + (linkFault ? " [Link Fault]" : "") + (dyingGasp ? " [Dying Gasp]" : "") + (criticalEvent ? " [Critical Event]" : ""),
    description: 'EFM OAM link state flags (Clause 57.4.2.1)',
    offset: flagsOffset,
    length: flagsAvail,
    children: [
      { name: 'Remote Stable', value: remoteStable, displayValue: String(remoteStable), offset: flagsOffset, length: flagsAvail, bitOffset: 9, bitLength: 1 },
      { name: 'Remote Evaluating', value: remoteEval, displayValue: String(remoteEval), offset: flagsOffset, length: flagsAvail, bitOffset: 10, bitLength: 1 },
      { name: 'Local Stable', value: localStable, displayValue: String(localStable), offset: flagsOffset, length: flagsAvail, bitOffset: 11, bitLength: 1 },
      { name: 'Local Evaluating', value: localEval, displayValue: String(localEval), offset: flagsOffset, length: flagsAvail, bitOffset: 12, bitLength: 1 },
      { name: 'Critical Event', value: criticalEvent, displayValue: String(criticalEvent), offset: flagsOffset, length: flagsAvail, bitOffset: 13, bitLength: 1 },
      { name: 'Dying Gasp', value: dyingGasp, displayValue: String(dyingGasp), offset: flagsOffset, length: flagsAvail, bitOffset: 14, bitLength: 1 },
      { name: 'Link Fault', value: linkFault, displayValue: String(linkFault), offset: flagsOffset, length: flagsAvail, bitOffset: 15, bitLength: 1 },
    ],
  });

  const codeOffset = reader.absoluteOffset;
  const codeAvail = Math.min(1, reader.remaining);
  const code = reader.readUint8();
  const codeName = EFM_CODES[code] ?? 'Unknown Code (' + toHex(code, 2) + ')';
  fields.push({ name: 'OAMPDU Code', value: code, displayValue: codeName + ' (' + toHex(code, 2) + ')', offset: codeOffset, length: codeAvail });
  context.metadata["efmOamCode"] = code;

  switch (code) {
    case 0x00:
      parseEfmTlvs(reader, fields, false);
      break;
    case 0x01: {
      // Event Notification: 2-octet Sequence Number then event TLVs.
      if (reader.remaining >= 2) {
        const seqOffset = reader.absoluteOffset;
        const seq = reader.readUint16();
        fields.push({ name: 'Sequence Number', value: seq, displayValue: String(seq), description: 'Event notification sequence number (wraps at 65535)', offset: seqOffset, length: 2 });
      }
      parseEfmTlvs(reader, fields, true);
      break;
    }
    case 0x02:
    case 0x03:
      // EFM Variable Request (Code 0x02) / Response (Code 0x03): the Data/Pad
      // field is a sequence of Variable Descriptors (Branch 1B + Leaf 2B) or
      // Variable Containers (Branch 1B + Leaf 2B + Width 1B + Value).
      // There is no outer Type/Length wrapper (IEEE 802.3ah 57.4.3.1/2).
      {
        const isResponse = code === 0x03;
        let idx = 0;
        while (reader.remaining >= (isResponse ? 4 : 3)) {
          // Trailing zero padding (Ethernet minimum-frame padding) is not a
          // descriptor: stop when every remaining byte is zero.
          const remainingBytes = reader.peekBytes(reader.remaining);
          if (remainingBytes.length > 0 && remainingBytes.every((b) => b === 0)) {
            const padOffset = reader.absoluteOffset;
            const pad = reader.readRemaining();
            fields.push({ name: 'Padding', value: pad, displayValue: bytesToHex(pad), offset: padOffset, length: pad.length });
            break;
          }
          idx++;
          const descStart = reader.absoluteOffset;
          const branch = reader.readUint8();
          const branchOff = reader.absoluteOffset - 1;
          const leaf = reader.readUint16();
          const leafOff = reader.absoluteOffset - 2;
          const children: ParsedField[] = [
            { name: 'Branch', value: branch, displayValue: toHex(branch, 2), offset: branchOff, length: 1 },
            { name: 'Leaf', value: leaf, displayValue: String(leaf) + ' (' + toHex(leaf, 4) + ')', offset: leafOff, length: 2 },
          ];
          let display = `Branch: ${toHex(branch, 2)}, Leaf: ${toHex(leaf, 4)}`;
          if (isResponse) {
            if (reader.remaining < 1) {
              children.push({
                name: 'Width',
                value: 0,
                displayValue: 'missing (truncated)',
                offset: reader.absoluteOffset,
                length: 0,
                isError: true,
                tags: ['Truncated'],
              });
            } else {
              const widthOff = reader.absoluteOffset;
              const width = reader.readUint8();
              const isIndication = (width & 0x80) !== 0;
              const widthDisplay = isIndication
                ? `${toHex(width, 2)} (Indication)`
                : `${width} bytes`;
              children.push({
                name: 'Width',
                value: width,
                displayValue: widthDisplay,
                description: isIndication ? 'Width 0x80..0xFF is an indication code; no Value octets follow' : 'Width of the Value field in octets',
                offset: widthOff,
                length: 1,
                tags: isIndication ? ['Indication'] : undefined,
              });
              display += `, Width: ${widthDisplay}`;
              if (!isIndication) {
                const actualValLen = Math.min(width, reader.remaining);
                if (actualValLen > 0) {
                  const valOff = reader.absoluteOffset;
                  const val = reader.readBytes(actualValLen);
                  children.push({ name: 'Value', value: val, displayValue: bytesToHex(val), offset: valOff, length: val.length });
                  display += `, Value: ${bytesToHex(val.subarray(0, Math.min(val.length, 8)))}${val.length > 8 ? '...' : ''}`;
                }
                if (actualValLen < width) {
                  const last = children[children.length - 1];
                  if (last) {
                    last.isError = true;
                    last.tags = [...(last.tags ?? []), 'Truncated'];
                  }
                }
              }
            }
          }
          fields.push({
            name: isResponse ? `Variable Container #${idx}` : `Variable Descriptor #${idx}`,
            value: leaf,
            displayValue: display,
            offset: descStart,
            length: reader.absoluteOffset - descStart,
            children,
          });
        }
        if (reader.remaining > 0) {
          const restOff = reader.absoluteOffset;
          const rest = reader.readRemaining();
          fields.push({ name: 'Trailing / Padding', value: rest, displayValue: bytesToHex(rest), offset: restOff, length: rest.length });
        }
      }
      break;
    case 0x04:
      if (reader.remaining >= 1) {
        const cmdOffset = reader.absoluteOffset;
        const cmd = reader.readUint8();
        fields.push({ name: 'Loopback Command', value: cmd, displayValue: cmd === 1 ? '1 (Enable Remote Loopback)' : cmd === 2 ? '2 (Disable Remote Loopback)' : String(cmd), offset: cmdOffset, length: 1 });
      }
      break;
    case 0xfe:
      if (reader.remaining >= 3) {
        const ouiOffset = reader.absoluteOffset;
        const ouiBytes = reader.readBytes(3);
        const oui = bytesToHex(ouiBytes);
        fields.push({ name: 'Organization Specific OUI', value: oui, displayValue: oui.slice(0, 2) + ':' + oui.slice(2, 4) + ':' + oui.slice(4, 6), offset: ouiOffset, length: 3 });
        if (reader.remaining > 0) {
          const restOffset = reader.absoluteOffset;
          const rest = reader.readRemaining();
          fields.push({ name: 'Organization Specific Data', value: rest, displayValue: bytesToHex(rest), offset: restOffset, length: rest.length });
        }
      }
      break;
    default:
      break;
  }

  if (reader.remaining > 0) {
    const restOffset = reader.absoluteOffset;
    const rest = reader.readRemaining();
    fields.push({ name: 'Data / Reserved', value: rest, displayValue: bytesToHex(rest), offset: restOffset, length: rest.length });
  }

  const headerLength = reader.absoluteOffset - startOffset;
  return {
    id: "layer_efm_oam_" + startOffset,
    protocol: 'EFM OAM (802.3ah)',
    layerCategory: 'Link',
    summary: 'EFM OAM, ' + codeName.split(' ')[0],
    headerLength,
    offset: startOffset,
    length: headerLength,
    fields,
    payload: null,
    docKey: 'cd_feature_eth-oam_efm',
    color: '#0ea5e9',
    truncated: reader.truncated ? true : undefined,
    warnings: reader.truncated ? ["EFM OAMPDU truncated"] : undefined,
  };
}

/** Decode one CFM TLV body into `children`. */
function parseCfmTlvBody(sub: PacketReader, tlvType: number, children: ParsedField[]): void {
  if (tlvType === 1 && sub.remaining >= 1) {
    // Sender ID TLV (802.1ag 21.5.2): Chassis ID Length(1) -> Chassis ID
    // Subtype(1) -> Chassis ID (Chassis ID Length octets) -> Management Address
    // Domain Length(1) + Domain -> Management Address Length(1) + Address.
    const chassisLenOffset = sub.absoluteOffset;
    const chassisLen = sub.readUint8();
    children.push({ name: 'Chassis ID Length', value: chassisLen, displayValue: `${chassisLen} bytes`, offset: chassisLenOffset, length: 1 });

    if (sub.remaining >= 1) {
      const subTypeOffset = sub.absoluteOffset;
      const chassisSubType = sub.readUint8();
      const chassisNames: Record<number, string> = {
        1: 'Chassis component', 2: 'Interface alias', 3: 'Port component',
        4: 'MAC address', 5: 'Network address', 6: 'Interface name', 7: 'Locally assigned',
      };
      children.push({ name: 'Chassis ID Subtype', value: chassisSubType, displayValue: (chassisNames[chassisSubType] ?? 'Subtype ' + chassisSubType), offset: subTypeOffset, length: 1 });
      const idLen = Math.min(chassisLen, sub.remaining);
      const idOffset = sub.absoluteOffset;
      const idBytes = sub.readBytes(idLen);
      let idDisplay = bytesToHex(idBytes);
      if (chassisSubType === 4 && idBytes.length >= 6) {
        idDisplay = bytesToMac(idBytes.subarray(0, 6));
      } else if (chassisSubType === 5 && idBytes.length >= 1) {
        const af = idBytes[0] ?? 0;
        const addr = idBytes.subarray(1);
        if (af === 1 && addr.length === 4) idDisplay = 'AFI 1 (IPv4): ' + bytesToIPv4(addr);
        else if (af === 2 && addr.length === 16) idDisplay = 'AFI 2 (IPv6): ' + bytesToIPv6(addr);
        else idDisplay = `AFI ${af}: ${bytesToHex(addr)}`;
      } else if (chassisSubType === 1 || chassisSubType === 2 || chassisSubType === 3 || chassisSubType === 6 || chassisSubType === 7) {
        idDisplay = bytesToString(idBytes);
      }
      children.push({ name: 'Chassis ID', value: idBytes, displayValue: idDisplay, offset: idOffset, length: idLen });
    }

    if (sub.remaining >= 1) {
      const domainLenOffset = sub.absoluteOffset;
      const domainLen = sub.readUint8();
      children.push({ name: 'Management Address Domain Length', value: domainLen, displayValue: `${domainLen} bytes`, offset: domainLenOffset, length: 1 });
      if (domainLen > 0) {
        const actualDomainLen = Math.min(domainLen, sub.remaining);
        const domainOffset = sub.absoluteOffset;
        const domain = sub.readBytes(actualDomainLen);
        children.push({ name: 'Management Address Domain', value: domain, displayValue: bytesToHex(domain), offset: domainOffset, length: actualDomainLen });
      }
    }

    if (sub.remaining >= 1) {
      const addrLenOffset = sub.absoluteOffset;
      const addrLen = sub.readUint8();
      children.push({ name: 'Management Address Length', value: addrLen, displayValue: `${addrLen} bytes`, offset: addrLenOffset, length: 1 });
      if (addrLen > 0) {
        const actualAddrLen = Math.min(addrLen, sub.remaining);
        const addrOffset = sub.absoluteOffset;
        const addr = sub.readBytes(actualAddrLen);
        let addrDisplay = bytesToHex(addr);
        if (addr.length === 4) addrDisplay = bytesToIPv4(addr);
        else if (addr.length === 16) addrDisplay = bytesToIPv6(addr);
        else if (addr.length === 6) addrDisplay = bytesToMac(addr);
        children.push({ name: 'Management Address', value: addr, displayValue: addrDisplay, offset: addrOffset, length: actualAddrLen });
      }
    }
  } else if (tlvType === 2 && sub.remaining >= 1) {
    const vOffset = sub.absoluteOffset;
    const value = sub.readUint8();
    // IEEE 802.1ag / cd_feature_eth-oam_cfm: 0 = psUp, 1 = psBlocked.
    const portNames: Record<number, string> = { 0: 'psUp (Up)', 1: 'psBlocked (Blocked)' };
    children.push({ name: 'Port Status', value: value, displayValue: (portNames[value] ?? 'Value ' + value), offset: vOffset, length: 1 });
  } else if (tlvType === 3) {
    // Data TLV: opaque data octets.
    if (sub.remaining > 0) {
      const dataOffset = sub.absoluteOffset;
      const data = sub.readRemaining();
      children.push({ name: 'Data', value: data, displayValue: bytesToHex(data), offset: dataOffset, length: data.length });
    }
  } else if (tlvType === 4 && sub.remaining >= 1) {
    const vOffset = sub.absoluteOffset;
    const value = sub.readUint8();
    const ifNames: Record<number, string> = {
      1: 'isUp', 2: 'isDown', 3: 'isTesting', 4: 'isUnknown', 5: 'isDormant', 6: 'isNotPresent', 7: 'isLowerLayerDown',
    };
    children.push({ name: 'Interface Status', value: value, displayValue: (ifNames[value] ?? 'Value ' + value), offset: vOffset, length: 1 });
  } else if ((tlvType === 5 || tlvType === 6) && sub.remaining >= 1) {
    const aOffset = sub.absoluteOffset;
    const action = sub.readUint8();
    const actionNames: Record<number, string> = tlvType === 5
      ? { 1: 'IngOK', 2: 'IngDown', 3: 'IngBlocked', 4: 'IngVID' }
      : { 1: 'EgrOK', 2: 'EgrDown', 3: 'EgrBlocked', 4: 'EgrVID' };
    children.push({ name: tlvType === 5 ? 'Ingress Action' : 'Egress Action', value: action, displayValue: (actionNames[action] ?? 'Value ' + action) + ' (' + action + ')', offset: aOffset, length: 1 });
    if (sub.remaining >= 6) {
      const macOffset = sub.absoluteOffset;
      const macBytes = sub.readBytes(6);
      children.push({ name: 'MAC Address', value: macBytes, displayValue: bytesToMac(macBytes), offset: macOffset, length: 6 });
    }
    if (sub.remaining >= 1) {
      const portLenOffset = sub.absoluteOffset;
      const portLen = sub.readUint8();
      children.push({ name: 'Port ID Length', value: portLen, displayValue: `${portLen} bytes`, offset: portLenOffset, length: 1 });
      if (sub.remaining >= 1) {
        const portSubOffset = sub.absoluteOffset;
        const portSubtype = sub.readUint8();
        const portNames: Record<number, string> = {
          1: 'Interface alias', 2: 'Port component', 3: 'MAC address',
          4: 'Network address', 5: 'Interface name', 6: 'Agent circuit ID', 7: 'Locally assigned',
        };
        children.push({ name: 'Port ID Subtype', value: portSubtype, displayValue: (portNames[portSubtype] ?? 'Subtype ' + portSubtype) + ' (' + portSubtype + ')', offset: portSubOffset, length: 1 });
        const actualPortLen = Math.min(portLen, sub.remaining);
        if (actualPortLen > 0) {
          const portOffset = sub.absoluteOffset;
          const portBytes = sub.readBytes(actualPortLen);
          let portDisplay = bytesToHex(portBytes);
          if (portSubtype === 3 && portBytes.length >= 6) portDisplay = bytesToMac(portBytes.subarray(0, 6));
          else if (portSubtype === 4 && portBytes.length >= 1) {
            const af = portBytes[0] ?? 0;
            const addr = portBytes.subarray(1);
            if (af === 1 && addr.length === 4) portDisplay = 'AFI 1 (IPv4): ' + bytesToIPv4(addr);
            else if (af === 2 && addr.length === 16) portDisplay = 'AFI 2 (IPv6): ' + bytesToIPv6(addr);
            else portDisplay = `AFI ${af}: ${bytesToHex(addr)}`;
          } else if (portSubtype === 1 || portSubtype === 2 || portSubtype === 5 || portSubtype === 6 || portSubtype === 7) {
            portDisplay = bytesToString(portBytes);
          }
          children.push({ name: 'Port ID', value: portBytes, displayValue: portDisplay, offset: portOffset, length: actualPortLen });
        }
      }
    }
  } else if (tlvType === 7) {
    // LTM Egress Identifier TLV: Egress Identifier (8 octets).
    if (sub.remaining >= 8) {
      const idOffset = sub.absoluteOffset;
      const idBytes = sub.readBytes(8);
      // Egress Identifier (8 octets): Unique Identifier (2) + MAC address (6).
      const uniqueId = (((idBytes[0] ?? 0) << 8) | (idBytes[1] ?? 0)) >>> 0;
      const mac = bytesToMac(idBytes.subarray(2, 8));
      children.push({ name: 'Egress Identifier', value: idBytes, displayValue: `${mac} / Unique ID ${uniqueId}`, offset: idOffset, length: 8 });
    }
  } else if (tlvType === 8) {
    // LTR Egress Identifier TLV: Last Egress Identifier (8 octets) +
    // Next Egress Identifier (8 octets).
    const readEgressId = (name: string): void => {
      if (sub.remaining < 8) return;
      const idOffset = sub.absoluteOffset;
      const idBytes = sub.readBytes(8);
      const uniqueId = (((idBytes[0] ?? 0) << 8) | (idBytes[1] ?? 0)) >>> 0;
      const mac = bytesToMac(idBytes.subarray(2, 8));
      children.push({ name, value: idBytes, displayValue: `${mac} / Unique ID ${uniqueId}`, offset: idOffset, length: 8 });
    };
    readEgressId('Last Egress Identifier');
    readEgressId('Next Egress Identifier');
  } else if (tlvType === 31 && sub.remaining >= 4) {
    const ouiOffset = sub.absoluteOffset;
    const ouiBytes = sub.readBytes(3);
    const oui = bytesToHex(ouiBytes);
    children.push({ name: 'OUI', value: oui, displayValue: oui.slice(0, 2) + ':' + oui.slice(2, 4) + ':' + oui.slice(4, 6), offset: ouiOffset, length: 3 });
    const subTypeOffset = sub.absoluteOffset;
    const subType = sub.readUint8();
    children.push({ name: 'Sub-Type', value: subType, displayValue: String(subType), offset: subTypeOffset, length: 1 });
    if (sub.remaining > 0) {
      const valOffset = sub.absoluteOffset;
      const val = sub.readRemaining();
      children.push({ name: 'Value', value: val, displayValue: bytesToHex(val), offset: valOffset, length: val.length });
    }
  }
  if (sub.remaining > 0) {
    const rest = sub.readRemaining();
    children.push({ name: "TLV Value", value: rest, displayValue: bytesToHex(rest), offset: sub.absoluteOffset - rest.length, length: rest.length });
  }
}

/** Decode the MAID (Maintenance Association ID) 48-byte field. */
function decodeMaid(maid: Uint8Array): { mdFormat: number; mdName: string; maFormat: number; maName: string; maFormatOffset: number } {
  if (maid.length < 2) return { mdFormat: -1, mdName: "", maFormat: -1, maName: "", maFormatOffset: -1 };
  let idx = 0;
  const mdFormat = maid[idx] ?? 0;
  idx++;
  const mdLen = maid[idx] ?? 0;
  idx++;
  let mdName = "";
  // MDNameFormat 0 and 1 carry no MD name (format 1 = "no MD name");
  // format 2 = MAC address, 3/4 = character string.
  if (mdLen > 0 && mdLen <= maid.length - idx && (mdFormat === 2 || mdFormat === 3 || mdFormat === 4)) {
    const mdBytes = maid.subarray(idx, idx + mdLen);
    mdName = mdFormat === 2 && mdLen === 6 ? bytesToMac(mdBytes) : bytesToString(mdBytes);
  }
  idx += mdLen;
  if (idx >= maid.length) return { mdFormat, mdName, maFormat: -1, maName: "", maFormatOffset: -1 };
  const maFormatOffset = idx;
  const maFormat = maid[idx] ?? 0;
  idx++;
  if (idx >= maid.length) return { mdFormat, mdName, maFormat, maName: "", maFormatOffset };
  const maLen = maid[idx] ?? 0;
  idx++;
  let maName = "";
  if (maLen > 0 && maLen <= maid.length - idx) {
    const maBytes = maid.subarray(idx, idx + maLen);
    maName = maFormat === 3 && maLen === 2
      ? String((((maBytes[0] ?? 0) << 8) | (maBytes[1] ?? 0)) >>> 0)
      : bytesToString(maBytes);
  }
  return { mdFormat, mdName, maFormat, maName, maFormatOffset };
}

/** CFM OAM (IEEE 802.1ag / ITU-T Y.1731) parser. */
function parseCfmOam(reader: PacketReader, context: ParseContext): ParsedLayer {
  const startOffset = reader.absoluteOffset;
  const fields: ParsedField[] = [];
  let cfmTruncated = false;
  const cfmWarnings: string[] = [];
  const markCfmTruncated = (message: string): void => {
    cfmTruncated = true;
    if (!cfmWarnings.includes(message)) cfmWarnings.push(message);
  };

  // Byte 0: MD Level (3 bits) + Version (5 bits).
  const b0Offset = reader.absoluteOffset;
  const b0 = reader.readUint8();
  const mdLevel = (b0 >> 5) & 0x07;
  const version = b0 & 0x1f;
  fields.push({
    name: 'MD Level & Version',
    value: b0,
    displayValue: 'MD Level: ' + mdLevel + ', Version: ' + version,
    offset: b0Offset,
    length: 1,
    children: [
      { name: 'MD Level', value: mdLevel, displayValue: String(mdLevel), offset: b0Offset, length: 1, bitOffset: 0, bitLength: 3 },
      { name: 'Version', value: version, displayValue: String(version), offset: b0Offset, length: 1, bitOffset: 3, bitLength: 5 },
    ],
  });

  const opcodeOffset = reader.absoluteOffset;
  const opcode = reader.readUint8();
  const opcodeName = CFM_OPCODES[opcode] ?? 'Unknown Opcode (' + opcode + ')';
  fields.push({ name: 'Opcode', value: opcode, displayValue: opcodeName + ' (' + opcode + ')', offset: opcodeOffset, length: 1 });
  context.metadata["cfmOpcode"] = opcode;

  // Flags: CCM carries RDI + period, AIS/LCK carry the measurement period.
  const flagsOffset = reader.absoluteOffset;
  const flagsAvail = Math.min(1, reader.remaining);
  const flags = reader.readUint8();
  let flagsDisplay = toHex(flags, 2);
  const flagsChildren: ParsedField[] = [];
  if (flagsAvail === 0) {
    flagsChildren.length = 0;
  } else if (opcode === 1) {
    const rdi = (flags >> 7) & 0x01;
    const period = flags & 0x07;
    flagsDisplay = 'RDI: ' + rdi + ', Period: ' + (CCM_PERIODS[period] ?? String(period));
    flagsChildren.push({ name: 'RDI (Remote Defect Indication)', value: rdi, displayValue: String(rdi), offset: flagsOffset, length: 1, bitOffset: 0, bitLength: 1 });
    flagsChildren.push({ name: 'CCM Interval / Period', value: period, displayValue: CCM_PERIODS[period] ?? String(period), offset: flagsOffset, length: 1, bitOffset: 5, bitLength: 3 });
  } else if (opcode === 33 || opcode === 35) {
    // AIS/LCK Flags: bits 1-3 (MSB-0 offset 5, length 3): 100=1s, 110=1min.
    const period = (flags >> 5) & 0x07;
    const periodName = AIS_PERIODS[period] ?? `Invalid (${period})`;
    flagsDisplay = 'Period: ' + periodName;
    flagsChildren.push({ name: 'Period', value: period, displayValue: periodName, offset: flagsOffset, length: 1, bitOffset: 5, bitLength: 3 });
    flagsChildren.push({ name: 'Reserved', value: flags & 0x1f, displayValue: String(flags & 0x1f), offset: flagsOffset, length: 1, bitOffset: 3, bitLength: 5 });
  } else {
    flagsChildren.length = 0;
  }
  if (flagsAvail > 0) {
    fields.push({ name: 'Flags', value: flags, displayValue: flagsDisplay, offset: flagsOffset, length: 1, children: flagsChildren.length > 0 ? flagsChildren : undefined });
  }

  // First TLV Offset: the PDU body before the TLVs must be honoured exactly.
  const firstTlvOffsetOffset = reader.absoluteOffset;
  const firstTlvOffsetAvail = Math.min(1, reader.remaining);
  const firstTlvOffset = reader.readUint8();
  if (firstTlvOffsetAvail > 0) {
    fields.push({ name: 'First TLV Offset', value: firstTlvOffset, displayValue: firstTlvOffset + ' bytes from PDU start', offset: firstTlvOffsetOffset, length: 1 });
  }

  // Fixed PDU body: First TLV Offset counts bytes AFTER the 4-byte common
  // header (802.1ag/Y.1731 semantics; CCM body = 70, R-APS body = 32).
  const bodyLength = Math.max(0, firstTlvOffset);
  const bodyAvailable = reader.remaining;
  if (bodyLength > bodyAvailable) {
    markCfmTruncated(`CFM PDU body truncated: First TLV Offset ${firstTlvOffset} exceeds the ${bodyAvailable} remaining bytes`);
  }
  const body = reader.createSubReader(Math.min(bodyLength, bodyAvailable));

  const parseCounter = (name: string): void => {
    if (body.remaining >= 4) {
      const off = body.absoluteOffset;
      const v = body.readUint32();
      fields.push({ name, value: v, displayValue: String(v) + " (" + toHex(v, 8) + ")", offset: off, length: 4 });
    }
  };

  /** Y.1731 / 802.1ag 8-octet timestamp: 4-octet seconds + 4-octet nanoseconds. */
  const readTimestamp8 = (name: string): void => {
    if (body.remaining < 8) return;
    const off = body.absoluteOffset;
    const seconds = body.readUint32();
    const nanoseconds = body.readUint32();
    const fraction = String(nanoseconds).padStart(9, '0');
    fields.push({
      name,
      value: `${seconds}.${fraction}`,
      displayValue: `${seconds}s ${nanoseconds}ns (${seconds}.${fraction} s)`,
      offset: off,
      length: 8,
      children: [
        { name: 'Seconds', value: seconds, displayValue: String(seconds), offset: off, length: 4 },
        { name: 'Nanoseconds', value: nanoseconds, displayValue: String(nanoseconds), offset: off + 4, length: 4 },
      ],
    });
  };

  const readReserved = (name: string, length: number): void => {
    if (body.remaining <= 0 || length <= 0) return;
    const off = body.absoluteOffset;
    const bytes = body.readBytes(Math.min(length, body.remaining));
    fields.push({ name, value: bytes, displayValue: bytesToHex(bytes), offset: off, length: bytes.length });
  };

  switch (opcode) {
    case 1: {
      // CCM: Sequence Number (4B), MEP ID (2B), MAID (48B), Y.1731 counters.
      if (body.remaining >= 4) {
        const seqOffset = body.absoluteOffset;
        const seq = body.readUint32();
        fields.push({ name: 'Sequence Number', value: seq, displayValue: String(seq), offset: seqOffset, length: 4 });
      }
      if (body.remaining >= 2) {
        const mepOffset = body.absoluteOffset;
        const mepId = body.readUint16();
        fields.push({ name: 'MEP ID (Maintenance End Point ID)', value: mepId, displayValue: String(mepId), offset: mepOffset, length: 2 });
      }
      if (body.remaining >= 48) {
        const maidOffset = body.absoluteOffset;
        const maid = body.readBytes(48);
        const parsed = decodeMaid(maid);
        fields.push({
          name: 'MAID (Maintenance Association ID)',
          value: maid,
          displayValue:
            (parsed.mdName !== "" ? "MD \"" + parsed.mdName + "\" / " : "") + (parsed.maName !== "" ? "MA \"" + parsed.maName + "\"" : "MAID " + bytesToHex(maid)),
          description: 'MAID: MD Name Format ' + parsed.mdFormat + ' (0/1 = no MD name), MA Name Format ' + parsed.maFormat,
          offset: maidOffset,
          length: 48,
          children: [
            { name: 'MD Name Format', value: parsed.mdFormat, displayValue: parsed.mdFormat <= 1 ? parsed.mdFormat + ' (no MD name)' : String(parsed.mdFormat), offset: maidOffset, length: 1 },
            { name: 'MA Name Format', value: parsed.maFormat, displayValue: String(parsed.maFormat), offset: maidOffset + (parsed.maFormatOffset >= 0 ? parsed.maFormatOffset : 1), length: 1 },
            { name: 'MAID Bytes', value: maid, displayValue: bytesToHex(maid), offset: maidOffset, length: 48 },
          ],
        });
      }
      if (body.remaining >= 16) {
        // Y.1731 CCM extension: TxFCl / RxFCb / TxFCb / Reserved.
        parseCounter("TxFCf (Forward Transmitted Frames)");
        parseCounter("RxFCb (Backward Received Frames)");
        parseCounter("TxFCb (Backward Transmitted Frames)");
        parseCounter("Reserved");
      }
      break;
    }
    case 2:
    case 3:
      parseCounter("Transaction ID / Sequence Number");
      break;
    case 4: {
      // LTR: Transaction ID, TTL, Relay Action.
      parseCounter("Transaction ID");
      if (body.remaining >= 1) {
        const ttlOffset = body.absoluteOffset;
        const ttl = body.readUint8();
        fields.push({ name: 'TTL', value: ttl, displayValue: String(ttl), offset: ttlOffset, length: 1 });
      }
      if (body.remaining >= 1) {
        const relayOffset = body.absoluteOffset;
        const relay = body.readUint8();
        fields.push({ name: 'Relay Action', value: relay, displayValue: (RELAY_ACTIONS[relay] ?? 'Value ' + relay) + ' (' + relay + ')', offset: relayOffset, length: 1 });
      }
      break;
    }
    case 5: {
      // LTM: Transaction ID, TTL, Original & Target MAC.
      parseCounter("Transaction ID");
      if (body.remaining >= 1) {
        const ttlOffset = body.absoluteOffset;
        const ttl = body.readUint8();
        fields.push({ name: 'TTL', value: ttl, displayValue: String(ttl), offset: ttlOffset, length: 1 });
      }
      if (body.remaining >= 6) {
        const origOffset = body.absoluteOffset;
        const origMac = body.readBytes(6);
        // FIX (IEEE 802.1ag Section 20.45): LTM carries the Original and Target
        // DESTINATION MAC addresses.
        fields.push({ name: 'Original Destination MAC', value: origMac, displayValue: bytesToMac(origMac), offset: origOffset, length: 6 });
      }
      if (body.remaining >= 6) {
        const tgtOffset = body.absoluteOffset;
        const tgtMac = body.readBytes(6);
        fields.push({ name: 'Target Destination MAC', value: tgtMac, displayValue: bytesToMac(tgtMac), offset: tgtOffset, length: 6 });
      }
      break;
    }
    case 42:
    case 43: {
      // LMM carries TxFCf; LMR echoes TxFCf and adds RxFCf / TxFCb / RxFCb.
      parseCounter("TxFCf (Forward Transmitted Frames)");
      if (opcode === 42) {
        parseCounter("RxFCf (Forward Received Frames)");
        parseCounter("TxFCb (Backward Transmitted Frames)");
        parseCounter("RxFCb (Backward Received Frames)");
      }
      break;
    }
    case 37: {
      // TST (IEEE 802.1ag / ITU-T Y.1731): Sequence Number (4B) + Test TLV.
      parseCounter('Sequence Number');
      if (body.remaining > 0) {
        const testOffset = body.absoluteOffset;
        const testTlv = body.readRemaining();
        fields.push({
          name: 'Test TLV',
          value: testTlv,
          displayValue: bytesToHex(testTlv),
          offset: testOffset,
          length: testTlv.length,
        });
      }
      break;
    }
    case 39: {
      // APS (G.8031 APS PDU): 4-byte APS-specific information:
      // Request/State (4b) + Protection Type (4b), Requested Signal Number
      // (1B), Bridged Signal Number (1B), Reserved (1B).
      const apsOffset = body.absoluteOffset;
      if (body.remaining >= 4) {
        const reqProt = body.readUint8();
        const requestState = (reqProt >> 4) & 0x0f;
        const protectionType = reqProt & 0x0f;
        const requestedSignal = body.readUint8();
        const bridgedSignal = body.readUint8();
        const apsReserved = body.readUint8();
        fields.push({
          name: 'APS Specific Information',
          value: reqProt,
          displayValue:
            `Request/State: ${requestState}, Protection Type: ${protectionType}, ` +
            `Requested Signal: ${requestedSignal}, Bridged Signal: ${bridgedSignal}, Reserved: ${apsReserved}`,
          description: 'G.8031 APS-specific information (4 bytes)',
          offset: apsOffset,
          length: 4,
          children: [
            { name: 'Request/State', value: requestState, displayValue: String(requestState), offset: apsOffset, length: 1, bitOffset: 0, bitLength: 4 },
            { name: 'Protection Type', value: protectionType, displayValue: String(protectionType), offset: apsOffset, length: 1, bitOffset: 4, bitLength: 4 },
            { name: 'Requested Signal Number', value: requestedSignal, displayValue: String(requestedSignal), offset: apsOffset + 1, length: 1 },
            { name: 'Bridged Signal Number', value: bridgedSignal, displayValue: String(bridgedSignal), offset: apsOffset + 2, length: 1 },
            { name: 'Reserved', value: apsReserved, displayValue: String(apsReserved), offset: apsOffset + 3, length: 1 },
          ],
        });
      } else if (body.remaining > 0) {
        const apsBytes = body.readRemaining();
        fields.push({
          name: 'APS Specific Information (truncated)',
          value: apsBytes,
          displayValue: bytesToHex(apsBytes),
          offset: apsOffset,
          length: apsBytes.length,
          isError: true,
          tags: ['Truncated'],
        });
      }
      break;
    }
    case 41: {
      // MCC (Y.1731 Maintenance Communication Channel): OUI (3B) +
      // SubOpCode (1B) + optional MCC Data.
      if (body.remaining >= 4) {
        const ouiOffset = body.absoluteOffset;
        const ouiBytes = body.readBytes(3);
        const oui = bytesToHex(ouiBytes);
        fields.push({ name: 'OUI', value: oui, displayValue: `${oui.slice(0, 2)}:${oui.slice(2, 4)}:${oui.slice(4, 6)}`, offset: ouiOffset, length: 3 });
        const subOpOffset = body.absoluteOffset;
        const subOpCode = body.readUint8();
        fields.push({ name: 'SubOpCode', value: subOpCode, displayValue: String(subOpCode), offset: subOpOffset, length: 1 });
        if (body.remaining > 0) {
          const dataOffset = body.absoluteOffset;
          const data = body.readRemaining();
          fields.push({ name: 'MCC Data', value: data, displayValue: bytesToHex(data), offset: dataOffset, length: data.length });
        }
      } else if (body.remaining > 0) {
        const mccOffset = body.absoluteOffset;
        const mccBytes = body.readRemaining();
        fields.push({
          name: 'MCC (truncated)',
          value: mccBytes,
          displayValue: bytesToHex(mccBytes),
          offset: mccOffset,
          length: mccBytes.length,
          isError: true,
          tags: ['Truncated'],
        });
      }
      break;
    }
    case 45:
      readTimestamp8("TxTimeStampf (Transmit Timestamp, forward)");
      readReserved("Reserved", 8);
      break;
    case 46:
    case 47: {
      // DMM: TxTimeStampf (8B) + Reserved (remaining).
      // DMR: TxTimeStampf + RxTimeStampf + TxTimeStampb (8B each) + Reserved 8B.
      // Each timestamp is 4-octet seconds + 4-octet nanoseconds (802.1ag/Y.1731).
      readTimestamp8("TxTimeStampf (Transmit Timestamp, forward)");
      if (opcode === 46) {
        readTimestamp8("RxTimeStampf (Receive Timestamp, forward)");
        readTimestamp8("TxTimeStampb (Transmit Timestamp, backward)");
        readReserved("Reserved", 8);
      } else {
        readReserved("Reserved", body.remaining);
      }
      break;
    }
    case 55:
    case 54: {
      // SLM carries the source frame count; SLR echoes it and adds the
      // responder frame count.
      parseCounter("SourceFC (Source Frame Count)");
      if (opcode === 54) {
        parseCounter("ResponseFC (Responder Frame Count)");
      }
      break;
    }
    default:
      break;
  }
  if (body.remaining > 0) {
    const rest = body.readRemaining();
    fields.push({ name: "PDU Body (remaining)", value: rest, displayValue: bytesToHex(rest), offset: body.absoluteOffset - rest.length, length: rest.length });
  }

  // TLVs (Type 1B + Length 2B + value; End TLV = single 0x00).
  while (reader.remaining >= 1) {
    const tlvStart = reader.absoluteOffset;
    const tlvType = reader.readUint8();
    if (tlvType === 0) {
      fields.push({ name: 'End TLV', value: 0, displayValue: '0x00 (End of CFM PDU)', offset: tlvStart, length: 1 });
      break;
    }
    if (reader.remaining < 2) {
      fields.push({
        name: 'Truncated CFM TLV',
        value: tlvType,
        displayValue: 'Type ' + tlvType + ' but length octets missing',
        offset: tlvStart,
        length: 1,
        isError: true,
        tags: ['Truncated'],
      });
      break;
    }
    const tlvLen = reader.readUint16();
    if (tlvLen > reader.remaining) {
      fields.push({
        name: 'Malformed CFM TLV',
        value: tlvType,
        displayValue: 'Type ' + tlvType + ', length ' + tlvLen + ' exceeds remaining ' + reader.remaining + ' bytes',
        offset: tlvStart,
        length: 3 + reader.remaining,
        isError: true,
        tags: ['Malformed'],
      });
      break;
    }
    const sub = reader.createSubReader(tlvLen);
    const children: ParsedField[] = [
      { name: 'Type', value: tlvType, displayValue: String(tlvType), offset: tlvStart, length: 1 },
      { name: 'Length', value: tlvLen, displayValue: tlvLen + ' bytes', offset: tlvStart + 1, length: 2 },
    ];
    parseCfmTlvBody(sub, tlvType, children);
    fields.push({
      name: (CFM_TLV_NAMES[tlvType] ?? 'CFM TLV') + ' (Type ' + tlvType + ')',
      value: tlvType,
      displayValue: tlvLen + ' bytes',
      offset: tlvStart,
      length: 3 + tlvLen,
      children,
    });
  }

  if (reader.remaining > 0) reader.skip(reader.remaining);

  const headerLength = reader.absoluteOffset - startOffset;
  return {
    id: "layer_cfm_oam_" + startOffset,
    protocol: 'CFM OAM (802.1ag / Y.1731)',
    layerCategory: 'Link',
    summary: 'CFM ' + opcodeName.split(' ')[0] + ', MD Level: ' + mdLevel + ', Opcode: ' + opcode,
    headerLength,
    offset: startOffset,
    length: headerLength,
    fields,
    payload: null,
    docKey: 'cd_feature_eth-oam_cfm',
    color: '#0284c7',
    truncated: cfmTruncated || reader.truncated ? true : undefined,
    warnings: cfmWarnings.length > 0
      ? cfmWarnings
      : reader.truncated
        ? ["CFM PDU truncated"]
        : undefined,
  };
}

/**
 * Ethernet OAM entry point. EFM (0x8809) and CFM (0x8902) are disambiguated
 * from `context.etherType` first; the header check is only the fallback.
 */
export function parseOAM(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 2) return null;
  // R-APS (ERPS, CFM opcode 40): delegate to the ERPS parser on a fork taken
  // BEFORE the common header is consumed, so the ERPS parser sees the full
  // PDU and no field is ever decoded twice. Falls through to CFM on failure.
  // FIX: only treat opcode-40 as an ERPS R-APS probe for CFM EtherType 0x8902
  // (or the no-context fallback). An EtherType 0x8809 EFM OAMPDU whose flags
  // low byte happens to be 0x28 must never be hijacked into ERPS.
  if (context.etherType !== 0x8809 && reader.peekUint8(1) === 40 && reader.remaining >= 36) {
    const erpsParser = registry.getParser("erps");
    if (erpsParser) {
      const child = reader.fork();
      const erpsLayer = erpsParser(child, context);
      if (erpsLayer !== null) {
        reader.adopt(child);
        return erpsLayer;
      }
    }
  }
  if (context.etherType === 0x8809) return parseEfmOam(reader, context);
  if (context.etherType === 0x8902) return parseCfmOam(reader, context);
  // Fallback: EFM OAMPDUs start with the slow-protocols subtype 0x03; a CFM
  // first octet has the MD level in the top 3 bits and version 0-1 below.
  const b0 = reader.peekUint8(0);
  if (b0 === 0x03) return parseEfmOam(reader, context);
  return parseCfmOam(reader, context);
}

// Register the OAM parser (detector probes 'cfm' / 'efm'; EtherType 0x8902
// dispatches here, 0x8809 reaches it through the slow-protocols parser).
registry.register('oam', parseOAM, ['cfm', 'efm', '802.3ah', '802.1ag', 'y1731', 'eth-oam']);
registry.registerEtherType(0x8902, 'oam');
