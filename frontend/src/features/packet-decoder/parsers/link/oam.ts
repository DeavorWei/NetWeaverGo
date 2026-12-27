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
  0: 'Invalid (0)',
  1: '1 second',
  2: '1 minute',
  3: '10 minutes',
};

const EFM_STATES: Record<number, string> = {
  0x00: 'Liar (transmitting info other than actual state)',
  0x01: 'Passive',
  0x02: 'Active (partial)',
  0x03: 'Active (full)',
  0x04: 'Forwarding',
  0x05: 'Loopback',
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
};

const RELAY_ACTIONS: Record<number, string> = {
  1: 'RlyHit (the LTM target MEP received it)',
  2: 'RlyFwd (forwarded towards the target MAC)',
  3: 'RlyBack (forwarded back towards the initiator)',
};

/** EFM OAM local state / configuration bit names. */
function efmOamConfigBits(config: number): string[] {
  const bits: string[] = [];
  if ((config & 0x01) !== 0) bits.push('Remote Loopback supported');
  if ((config & 0x02) !== 0) bits.push('Uni-Directional supported');
  if ((config & 0x04) !== 0) bits.push('Link Events supported');
  if ((config & 0x08) !== 0) bits.push('Variable Retrieval supported');
  return bits;
}

/** Parse one EFM Information TLV body (Local 0x01 / Remote 0x02). */
function parseEfmInfoTlvBody(sub: PacketReader, _tlvStart: number, tlvType: number, fields: ParsedField[]): void {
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
    fields.push({ name: 'State', value: state, displayValue: (EFM_STATES[state] ?? 'State ' + state) + ' (' + toHex(state, 2) + ')', offset: stateOffset, length: 1 });
  }
  if (sub.remaining >= 2) {
    const cfgOffset = sub.absoluteOffset;
    const config = sub.readUint16();
    const bits = efmOamConfigBits(config);
    fields.push({ name: 'OAM Config', value: config, displayValue: toHex(config, 4) + (bits.length > 0 ? ' (' + bits.join(', ') + ')' : ''), offset: cfgOffset, length: 2 });
  }
  if (sub.remaining >= 2) {
    const pduCfgOffset = sub.absoluteOffset;
    const pduConfig = sub.readUint16();
    fields.push({ name: 'OAMPDU Config / Max PDU Size', value: pduConfig, displayValue: pduConfig + ' bytes', offset: pduCfgOffset, length: 2 });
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

/** Parse one EFM Event Notification TLV body (types 1-4). */
function parseEfmEventTlvBody(sub: PacketReader, _tlvStart: number, tlvType: number, fields: ParsedField[]): void {
  let totalsDone = false;
  if (sub.remaining >= 1) {
    const vOffset = sub.absoluteOffset;
    const version = sub.readUint8();
    fields.push({ name: 'Version', value: version, displayValue: toHex(version, 2), offset: vOffset, length: 1 });
  }
  if (sub.remaining >= 2) {
    const tsOffset = sub.absoluteOffset;
    const timestamp = sub.readUint16();
    fields.push({ name: 'Timestamp', value: timestamp, displayValue: timestamp + ' ms', offset: tsOffset, length: 2 });
  }
  if (tlvType === 1 || tlvType === 2) {
    // Window (8B) + Threshold (8B) + Count (8B) + Running Totals (4B + 2B).
    if (sub.remaining >= 8) {
      const wOffset = sub.absoluteOffset;
      const w = sub.readUint64();
      fields.push({ name: tlvType === 1 ? 'Errored Symbol Period Window' : 'Errored Frame Window', value: w, displayValue: String(w), offset: wOffset, length: 8 });
    }
    if (sub.remaining >= 8) {
      const thOffset = sub.absoluteOffset;
      const th = sub.readUint64();
      fields.push({ name: 'Threshold', value: th, displayValue: String(th), offset: thOffset, length: 8 });
    }
    if (sub.remaining >= 8) {
      const cOffset = sub.absoluteOffset;
      const count = sub.readUint64();
      fields.push({ name: tlvType === 1 ? 'Errored Symbol Period' : 'Errored Frames', value: count, displayValue: String(count), offset: cOffset, length: 8 });
    }
  } else if (tlvType === 3) {
    // FIX (IEEE 802.3ah Section 57.5.3.2): the Errored Frame Period Event TLV
    // carries Window (4B) + Threshold (4B) + Errored Frames (4B), then the
    // 8-byte Error Running Total and the 4-byte Event Running Total.
    if (sub.remaining >= 4) {
      const wOffset = sub.absoluteOffset;
      const w = sub.readUint32();
      fields.push({ name: 'Errored Frame Period Window', value: w, displayValue: `${w} frames`, offset: wOffset, length: 4 });
    }
    if (sub.remaining >= 4) {
      const thOffset = sub.absoluteOffset;
      const th = sub.readUint32();
      fields.push({ name: 'Errored Frame Period Threshold', value: th, displayValue: `${th} frames`, offset: thOffset, length: 4 });
    }
    if (sub.remaining >= 4) {
      const cOffset = sub.absoluteOffset;
      const count = sub.readUint32();
      fields.push({ name: 'Errored Frames (period)', value: count, displayValue: String(count), offset: cOffset, length: 4 });
    }
    if (sub.remaining >= 8) {
      const rtOffset = sub.absoluteOffset;
      const runningTotal = sub.readUint64();
      fields.push({ name: 'Error Running Total', value: runningTotal, displayValue: String(runningTotal), offset: rtOffset, length: 8 });
    }
    if (sub.remaining >= 4) {
      const ertOffset = sub.absoluteOffset;
      const eventTotal = sub.readUint32();
      fields.push({ name: 'Event Running Total', value: eventTotal, displayValue: String(eventTotal), offset: ertOffset, length: 4 });
    }
    totalsDone = true;
  }
  if (tlvType === 4) {
    if (sub.remaining >= 2) {
      const thOffset = sub.absoluteOffset;
      const th = sub.readUint16();
      fields.push({ name: 'Errored Frame Seconds Threshold', value: th, displayValue: String(th) + ' seconds', offset: thOffset, length: 2 });
    }
    if (sub.remaining >= 4) {
      const cOffset = sub.absoluteOffset;
      const count = sub.readUint32();
      fields.push({ name: 'Errored Frame Seconds Summary', value: count, displayValue: String(count) + ' seconds', offset: cOffset, length: 4 });
    }
  }
  if (!totalsDone && sub.remaining >= 4) {
    const rtOffset = sub.absoluteOffset;
    const runningTotal = sub.readUint32();
    fields.push({ name: 'Error Running Total', value: runningTotal, displayValue: String(runningTotal), offset: rtOffset, length: 4 });
  }
  if (!totalsDone && sub.remaining >= 2) {
    const ertOffset = sub.absoluteOffset;
    const eventTotal = sub.readUint16();
    fields.push({ name: 'Event Running Total', value: eventTotal, displayValue: String(eventTotal), offset: ertOffset, length: 2 });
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

    fields.push({
      name: (EFM_EVENT_NAMES[tlvType] ?? 'Information TLV') + (tlvType === 1 ? ' (Local)' : tlvType === 2 ? ' (Remote)' : ''),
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
    length: 2,
    children: [
      { name: 'Remote Stable', value: remoteStable, displayValue: String(remoteStable), offset: flagsOffset, length: 2, bitOffset: 9, bitLength: 1 },
      { name: 'Remote Evaluating', value: remoteEval, displayValue: String(remoteEval), offset: flagsOffset, length: 2, bitOffset: 10, bitLength: 1 },
      { name: 'Local Stable', value: localStable, displayValue: String(localStable), offset: flagsOffset, length: 2, bitOffset: 11, bitLength: 1 },
      { name: 'Local Evaluating', value: localEval, displayValue: String(localEval), offset: flagsOffset, length: 2, bitOffset: 12, bitLength: 1 },
      { name: 'Critical Event', value: criticalEvent, displayValue: String(criticalEvent), offset: flagsOffset, length: 2, bitOffset: 13, bitLength: 1 },
      { name: 'Dying Gasp', value: dyingGasp, displayValue: String(dyingGasp), offset: flagsOffset, length: 2, bitOffset: 14, bitLength: 1 },
      { name: 'Link Fault', value: linkFault, displayValue: String(linkFault), offset: flagsOffset, length: 2, bitOffset: 15, bitLength: 1 },
    ],
  });

  const codeOffset = reader.absoluteOffset;
  const code = reader.readUint8();
  const codeName = EFM_CODES[code] ?? 'Unknown Code (' + toHex(code, 2) + ')';
  fields.push({ name: 'OAMPDU Code', value: code, displayValue: codeName + ' (' + toHex(code, 2) + ')', offset: codeOffset, length: 1 });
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
      // Variable Request / Response: Variable Descriptor TLVs.
      while (reader.remaining >= 2) {
        const tlvStart = reader.absoluteOffset;
        const tlvType = reader.peekUint8(0);
        if (tlvType === 0x00) {
          reader.skip(1);
          fields.push({ name: 'End of TLV Marker', value: 0, displayValue: '0x00 (End of EFM TLVs)', offset: tlvStart, length: 1 });
          break;
        }
        const tlvLen = reader.peekUint8(1);
        if (tlvLen < 2 || tlvLen > reader.remaining) break;
        reader.skip(2);
        const sub = reader.createSubReader(tlvLen - 2);
        const children: ParsedField[] = [
          { name: 'Type', value: tlvType, displayValue: String(tlvType), offset: tlvStart, length: 1 },
          { name: 'Length', value: tlvLen, displayValue: tlvLen + ' bytes', offset: tlvStart + 1, length: 1 },
        ];
        if (sub.remaining >= 1) {
          const branchOffset = sub.absoluteOffset;
          const branch = sub.readUint8();
          children.push({ name: 'Branch', value: branch, displayValue: toHex(branch, 2), offset: branchOffset, length: 1 });
        }
        if (sub.remaining >= 1) {
          const leafOffset = sub.absoluteOffset;
          const leaf = sub.readUint8();
          children.push({ name: 'Leaf', value: leaf, displayValue: String(leaf), offset: leafOffset, length: 1 });
        }
        if (sub.remaining > 0) {
          const rest = sub.readRemaining();
          children.push({ name: 'Data', value: rest, displayValue: bytesToHex(rest), offset: sub.absoluteOffset - rest.length, length: rest.length });
        }
        fields.push({ name: 'Variable Descriptor TLV (Type ' + tlvType + ')', value: tlvType, displayValue: tlvLen + ' bytes', offset: tlvStart, length: tlvLen, children });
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
    // Sender ID: chassis ID subtype + chassis ID + optional management domain
    // and management address.
    const subTypeOffset = sub.absoluteOffset;
    const chassisSubType = sub.readUint8();
    const chassisNames: Record<number, string> = { 1: 'Chassis component', 2: 'Interface alias', 3: 'Port component', 4: 'MAC address', 5: 'Network address' };
    children.push({ name: 'Chassis ID Subtype', value: chassisSubType, displayValue: (chassisNames[chassisSubType] ?? 'Subtype ' + chassisSubType), offset: subTypeOffset, length: 1 });
    if (chassisSubType === 4 && sub.remaining >= 6) {
      const macOffset = sub.absoluteOffset;
      const macBytes = sub.readBytes(6);
      children.push({ name: 'Chassis ID', value: macBytes, displayValue: bytesToMac(macBytes), offset: macOffset, length: 6 });
    } else if (chassisSubType === 5 && sub.remaining >= 1) {
      const afOffset = sub.absoluteOffset;
      const af = sub.readUint8();
      if (af === 1 && sub.remaining >= 4) {
        const ipBytes = sub.readBytes(4);
        children.push({ name: 'Chassis ID (Network Address)', value: ipBytes, displayValue: 'AFI 1 (IPv4): ' + bytesToIPv4(ipBytes), offset: afOffset, length: 5 });
      } else if (af === 2 && sub.remaining >= 16) {
        const ipBytes = sub.readBytes(16);
        children.push({ name: 'Chassis ID (Network Address)', value: ipBytes, displayValue: 'AFI 2 (IPv6): ' + bytesToIPv6(ipBytes), offset: afOffset, length: 17 });
      }
    }
  } else if (tlvType === 2 && sub.remaining >= 1) {
    const vOffset = sub.absoluteOffset;
    const value = sub.readUint8();
    const portNames: Record<number, string> = { 1: "Blocked (not forwarding)", 2: "Up (forwarding)" };
    children.push({ name: 'Port Status', value: value, displayValue: (portNames[value] ?? 'Value ' + value), offset: vOffset, length: 1 });
  } else if (tlvType === 4 && sub.remaining >= 1) {
    const vOffset = sub.absoluteOffset;
    const value = sub.readUint8();
    const ifNames: Record<number, string> = {
      1: 'up', 2: 'down', 3: 'testing', 4: 'unknown', 5: 'dormant', 6: 'notPresent', 7: 'lowerLayerDown',
    };
    children.push({ name: 'Interface Status', value: value, displayValue: (ifNames[value] ?? 'Value ' + value), offset: vOffset, length: 1 });
  } else if ((tlvType === 5 || tlvType === 6) && sub.remaining >= 1) {
    const aOffset = sub.absoluteOffset;
    const action = sub.readUint8();
    children.push({ name: tlvType === 5 ? 'Ingress Action' : 'Egress Action', value: action, displayValue: String(action), offset: aOffset, length: 1 });
    if (action === 1 && sub.remaining >= 6) {
      const macOffset = sub.absoluteOffset;
      const macBytes = sub.readBytes(6);
      children.push({ name: 'MAC Address', value: macBytes, displayValue: bytesToMac(macBytes), offset: macOffset, length: 6 });
    }
  } else if (tlvType === 31 && sub.remaining >= 3) {
    const ouiOffset = sub.absoluteOffset;
    const ouiBytes = sub.readBytes(3);
    const oui = bytesToHex(ouiBytes);
    children.push({ name: 'OUI', value: oui, displayValue: oui.slice(0, 2) + ':' + oui.slice(2, 4) + ':' + oui.slice(4, 6), offset: ouiOffset, length: 3 });
  }
  if (sub.remaining > 0) {
    const rest = sub.readRemaining();
    children.push({ name: "TLV Value", value: rest, displayValue: bytesToHex(rest), offset: sub.absoluteOffset - rest.length, length: rest.length });
  }
}

/** Decode the MAID (Maintenance Association ID) 48-byte field. */
function decodeMaid(maid: Uint8Array): { mdFormat: number; mdName: string; maFormat: number; maName: string } {
  if (maid.length < 2) return { mdFormat: -1, mdName: "", maFormat: -1, maName: "" };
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
  if (idx >= maid.length) return { mdFormat, mdName, maFormat: -1, maName: "" };
  const maFormat = maid[idx] ?? 0;
  idx++;
  if (idx >= maid.length) return { mdFormat, mdName, maFormat, maName: "" };
  const maLen = maid[idx] ?? 0;
  idx++;
  let maName = "";
  if (maLen > 0 && maLen <= maid.length - idx) {
    const maBytes = maid.subarray(idx, idx + maLen);
    maName = maFormat === 3 && maLen === 2
      ? String((((maBytes[0] ?? 0) << 8) | (maBytes[1] ?? 0)) >>> 0)
      : bytesToString(maBytes);
  }
  return { mdFormat, mdName, maFormat, maName };
}

/** CFM OAM (IEEE 802.1ag / ITU-T Y.1731) parser. */
function parseCfmOam(reader: PacketReader, context: ParseContext): ParsedLayer {
  const startOffset = reader.absoluteOffset;
  const fields: ParsedField[] = [];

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
    const period = (flags >> 5) & 0x03;
    flagsDisplay = 'Period: ' + (AIS_PERIODS[period] ?? String(period));
    flagsChildren.push({ name: 'Period', value: period, displayValue: AIS_PERIODS[period] ?? String(period), offset: flagsOffset, length: 1, bitOffset: 5, bitLength: 2 });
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
  const body = reader.createSubReader(Math.min(bodyLength, reader.remaining));

  const parseCounter = (name: string): void => {
    if (body.remaining >= 4) {
      const off = body.absoluteOffset;
      const v = body.readUint32();
      fields.push({ name, value: v, displayValue: String(v) + " (" + toHex(v, 8) + ")", offset: off, length: 4 });
    }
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
            { name: 'MA Name Format', value: parsed.maFormat, displayValue: String(parsed.maFormat), offset: maidOffset + 1, length: 1 },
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
    case 45:
      parseCounter("TxTimeStampf (Transmit Timestamp, forward)");
      break;
    case 46:
    case 47: {
      // DMM carries TxTimeStampf; DMR echoes it and adds the other timestamps.
      parseCounter("TxTimeStampf (Transmit Timestamp, forward)");
      if (opcode === 46) {
        parseCounter("RxTimeStampf (Receive Timestamp, forward)");
        parseCounter("TxTimeStampb (Transmit Timestamp, backward)");
        parseCounter("RxTimeStampb (Receive Timestamp, backward)");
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
    truncated: reader.truncated ? true : undefined,
    warnings: reader.truncated ? ["CFM PDU truncated"] : undefined,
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
