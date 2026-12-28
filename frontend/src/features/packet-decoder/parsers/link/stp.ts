// frontend/src/features/packet-decoder/parsers/link/stp.ts
// STP / RSTP / MSTP BPDU parser (IEEE 802.1D / 802.1w / 802.1s).
import type { ParsedField, ParsedLayer, ParseContext } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToMac, toHex } from '../../engine/utils';

function hx(value: number, width: number): string {
  const raw = toHex(value, width);
  return '0x' + (raw.startsWith('0x') ? raw.slice(2) : raw);
}

export const STP_PROTO_VERSIONS: Record<number, string> = {
  0: 'STP (IEEE 802.1D Spanning Tree)',
  2: 'RSTP (IEEE 802.1w Rapid Spanning Tree)',
  3: 'MSTP (IEEE 802.1s Multiple Spanning Tree)',
};

export const BPDU_TYPES: Record<number, string> = {
  0x00: 'Configuration BPDU',
  0x80: 'Topology Change Notification (TCN)',
  0x02: 'RST / MST BPDU',
};

const PORT_ROLES: Record<number, string> = {
  0: 'Unknown (0)',
  1: 'Alternate / Backup (1)',
  2: 'Root (2)',
  3: 'Designated (3)',
};

/** Parse an 8-byte Bridge/Root ID (priority 4b + sysID ext 12b + MAC 6b). */
function parseBridgeIdentifier(reader: PacketReader, fieldName: string): { priority: number; extId: number; mac: string } {
  const startOffset = reader.absoluteOffset;
  const rawPriExt = reader.readUint16();
  const priority = (rawPriExt >> 12) * 4096;
  const extId = rawPriExt & 0x0fff;
  const mac = bytesToMac(reader.readBytes(6));
  // IEEE 802.1s/T: the 16-bit priority field is priority (top 4 bits) plus
  // the system ID extension / VLAN (low 12 bits). The two must be displayed
  // as separate components, never summed into a single bridge priority.
  const display = `${priority} / ${extId} / ${mac}`;
  reader.customField(fieldName, display, display, startOffset, 8, {
    description: `${fieldName}: priority / system ID extension (VLAN) / MAC`,
    children: [
      {
        name: 'Bridge Priority',
        value: priority,
        displayValue: `${priority}`,
        description: 'Bridge priority (top 4 bits, 4096 step)',
        offset: startOffset,
        length: 2,
        bitOffset: 0,
        bitLength: 4,
      },
      {
        name: 'System ID Extension (VLAN ID)',
        value: extId,
        displayValue: `${extId}`,
        description: 'System ID extension / VLAN number (low 12 bits)',
        offset: startOffset,
        length: 2,
        bitOffset: 4,
        bitLength: 12,
      },
      { name: 'System MAC', value: mac, displayValue: mac, description: 'Bridge MAC address (6 bytes)', offset: startOffset + 2, length: 6 },
    ],
  });
  return { priority, extId, mac };
}

/**
 * Parse a 1-byte BPDU flags field. `masterBit` names the top bit
 * (TCA in CIST BPDUs, Master in MSTI records).
 */
function parseBpduFlags(reader: PacketReader, masterBit = false): ParsedField {
  const offset = reader.absoluteOffset;
  const flags = reader.readUint8();
  const top = (flags >> 7) & 0x01;
  const agreement = (flags >> 6) & 0x01;
  const forwarding = (flags >> 5) & 0x01;
  const learning = (flags >> 4) & 0x01;
  const role = (flags >> 2) & 0x03;
  const proposal = (flags >> 1) & 0x01;
  const tc = flags & 0x01;

  const flagNames: string[] = [];
  flagNames.push(masterBit ? (top ? 'Master' : '') : top ? 'TCA' : '');
  if (agreement) flagNames.push('Agreement');
  if (forwarding) flagNames.push('Forwarding');
  if (learning) flagNames.push('Learning');
  flagNames.push(`Role: ${PORT_ROLES[role]}`);
  if (proposal) flagNames.push('Proposal');
  if (tc) flagNames.push('TC');

  const cleanNames = flagNames.filter((n) => n.length > 0);
  const display = `${hx(flags, 2)} (${cleanNames.join(', ')})`;

  return {
    name: masterBit ? 'MSTI Flags' : 'BPDU Flags',
    value: flags,
    displayValue: display,
    description: 'BPDU topology change and port state flags (8 bits)',
    offset,
    length: 1,
    children: [
      { name: masterBit ? 'Master' : 'Topology Change Acknowledgment (TCA)', value: top, displayValue: `${top}`, offset, length: 1, bitOffset: 0, bitLength: 1 },
      { name: 'Agreement', value: agreement, displayValue: `${agreement}`, offset, length: 1, bitOffset: 1, bitLength: 1 },
      { name: 'Forwarding', value: forwarding, displayValue: `${forwarding}`, offset, length: 1, bitOffset: 2, bitLength: 1 },
      { name: 'Learning', value: learning, displayValue: `${learning}`, offset, length: 1, bitOffset: 3, bitLength: 1 },
      { name: 'Port Role', value: role, displayValue: `${role} (${PORT_ROLES[role]})`, offset, length: 1, bitOffset: 4, bitLength: 2 },
      { name: 'Proposal', value: proposal, displayValue: `${proposal}`, offset, length: 1, bitOffset: 6, bitLength: 1 },
      { name: 'Topology Change (TC)', value: tc, displayValue: `${tc}`, offset, length: 1, bitOffset: 7, bitLength: 1 },
    ],
  };
}

/** Parse one 16-byte MSTI record with corrected priority bit math. */
function parseMstiRecord(sub: PacketReader, index: number): void {
  const mstiStart = sub.absoluteOffset;
  const flagsField = parseBpduFlags(sub, true);
  const mstiPriExt = sub.readUint16();
  const mstiInstance = mstiPriExt & 0x0fff;
  const mstiPri = (mstiPriExt >> 12) * 4096;
  const mstiMac = bytesToMac(sub.readBytes(6));
  const mstiCost = sub.readUint32();
  const mstiBridgePriRaw = sub.readUint8();
  const mstiBridgePri = (mstiBridgePriRaw >> 4) * 4096; // high nibble only
  const mstiPortPriRaw = sub.readUint8();
  const mstiPortPri = (mstiPortPriRaw >> 4) * 16; // high nibble only
  const mstiHops = sub.readUint8();

  sub.customField(`MSTI Record ${index} (Instance ${mstiInstance})`, mstiInstance, `Instance: ${mstiInstance}, Root: ${mstiPri} / ${mstiInstance} / ${mstiMac}, Cost: ${mstiCost}`, mstiStart, 16, {
    children: [
      flagsField,
      { name: 'MSTI Instance ID', value: mstiInstance, displayValue: `${mstiInstance} (Priority: ${mstiPri})`, offset: mstiStart + 1, length: 2 },
      { name: 'MSTI Regional Root MAC', value: mstiMac, displayValue: mstiMac, offset: mstiStart + 3, length: 6 },
      { name: 'MSTI Internal Root Path Cost', value: mstiCost, displayValue: `${mstiCost}`, offset: mstiStart + 9, length: 4 },
      { name: 'MSTI Bridge Priority', value: mstiBridgePri, displayValue: `${mstiBridgePri} (raw ${hx(mstiBridgePriRaw, 2)})`, offset: mstiStart + 13, length: 1 },
      { name: 'MSTI Port Priority', value: mstiPortPri, displayValue: `${mstiPortPri} (raw ${hx(mstiPortPriRaw, 2)})`, offset: mstiStart + 14, length: 1 },
      { name: 'MSTI Remaining Hops', value: mstiHops, displayValue: `${mstiHops}`, offset: mstiStart + 15, length: 1 },
    ],
  });
}

/**
 * STP / RSTP / MSTP parser.
 */
export function parseSTP(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 4) {
    return null;
  }
  // Protocol Identifier must be 0x0000 - reject cleanly before any field.
  if (reader.peekUint16() !== 0) {
    return null;
  }

  const startOffset = reader.absoluteOffset;
  const initialCursor = reader.cursor;
  const warnings: string[] = [];
  let truncated = false;
  const markTruncated = (message: string): void => {
    truncated = true;
    if (!warnings.includes(message)) warnings.push(message);
  };

  context.metadata['l2Protocol'] = 'stp';

  // 1. Common BPDU header (4 bytes).
  reader.fieldUint16('Protocol Identifier', {
    displayValue: (v) => `${hx(v, 4)} (IEEE 802.1D STP)`,
  });
  const version = reader.fieldUint8('Protocol Version Identifier', {
    displayValue: (v) => `${v} (${STP_PROTO_VERSIONS[v] || 'Unknown Version'})`,
  });
  context.metadata['stpVersion'] = version;
  const bpduType = reader.fieldUint8('BPDU Type', {
    displayValue: (v) => `${hx(v, 2)} (${BPDU_TYPES[v] || 'Unknown Type'})`,
  });

  // TCN BPDU carries only the 4-byte header.
  if (bpduType === 0x80) {
    const headerLength = reader.cursor - initialCursor;
    return {
      id: `layer_stp_${startOffset}`,
      protocol: 'STP TCN BPDU',
      layerCategory: 'Link',
      summary: 'Spanning Tree Topology Change Notification BPDU',
      headerLength,
      offset: startOffset,
      length: headerLength,
      fields: reader.fields,
      payload: null,
      nextProtocol: null,
      docKey: 'cd_feature_mstp_message_format',
      color: '#f59e0b',
    };
  }

  // 2. Configuration BPDU / RST / MST core fields: exactly 31 more bytes.
  if (reader.remaining < 31) {
    return null;
  }

  reader.addField(parseBpduFlags(reader));
  const rootId = parseBridgeIdentifier(reader, 'Root Identifier');
  const rootPathCost = reader.fieldUint32('Root Path Cost');
  const bridgeId = parseBridgeIdentifier(reader, 'Bridge Identifier');

  // Port Identifier (2 bytes: priority 4b + port number 12b).
  const portIdOffset = reader.absoluteOffset;
  const portIdRaw = reader.readUint16();
  const portPri = (portIdRaw >> 12) * 16;
  const portNum = portIdRaw & 0x0fff;
  reader.customField('Port Identifier', portIdRaw, `${hx(portIdRaw, 4)} (Priority: ${portPri}, Port: ${portNum})`, portIdOffset, 2, {
    children: [
      { name: 'Port Priority', value: portPri, displayValue: `${portPri}`, offset: portIdOffset, length: 2, bitOffset: 0, bitLength: 4 },
      { name: 'Port Number', value: portNum, displayValue: `${portNum}`, offset: portIdOffset, length: 2, bitOffset: 4, bitLength: 12 },
    ],
  });

  // Timers (in 1/256 seconds).
  reader.fieldUint16('Message Age', { displayValue: (v) => `${(v / 256).toFixed(1)}s (${v})` });
  reader.fieldUint16('Max Age', { displayValue: (v) => `${(v / 256).toFixed(1)}s (${v})` });
  reader.fieldUint16('Hello Time', { displayValue: (v) => `${(v / 256).toFixed(1)}s (${v})` });
  reader.fieldUint16('Forward Delay', { displayValue: (v) => `${(v / 256).toFixed(1)}s (${v})` });

  // 3. RSTP extension: Version 1 Length (always 0).
  if (version >= 2) {
    if (reader.remaining >= 1) {
      reader.fieldUint8('Version 1 Length', { displayValue: (v) => `${v} bytes` });
    } else {
      markTruncated('BPDU truncated before the RSTP/MSTP Version 1 Length field');
    }
  }

  // 4. MSTP extension. Huawei VRP and the vendor documentation capture emit
  //    Version 3 Length = 0 while still appending the 64-byte fixed MST
  //    Configuration Identifier + CIST fields directly; other devices fill in
  //    the real number (>= 64). Both forms must parse identically.
  if (version === 3) {
    if (reader.remaining < 2) {
      markTruncated('MSTP BPDU truncated before the Version 3 Length field');
    } else {
      const v3Len = reader.fieldUint16('Version 3 Length', { displayValue: (v) => `${v} bytes` });
      let regionLen: number;
      if (v3Len === 0) {
        // Legacy/VRP default: no explicit length, the MST extension runs to the
        // end of the bounded BPDU body supplied by LLC.
        regionLen = reader.remaining;
      } else {
        if (v3Len < 64) {
          markTruncated(`MSTP Version 3 Length ${v3Len} is smaller than the mandatory 64-byte MST configuration`);
        }
        if (v3Len > reader.remaining) {
          markTruncated(`MSTP Version 3 Length ${v3Len} exceeds the ${reader.remaining} remaining bytes`);
        }
        regionLen = Math.min(v3Len, reader.remaining);
      }

      const sub = reader.createSubReader(regionLen);
      if (sub.remaining < 64) {
        markTruncated(`MSTP fixed MST configuration truncated: ${sub.remaining} of 64 bytes present`);
        if (sub.remaining > 0) {
          const restOffset = sub.absoluteOffset;
          const rest = sub.readRemaining();
          sub.customField(
            'MST Configuration (truncated)',
            rest,
            `${rest.length} bytes present (64-byte fixed MST configuration incomplete)`,
            restOffset,
            rest.length,
            { isError: true, tags: ['Truncated'] },
          );
        }
      } else {
        // MST Configuration Identifier (51 bytes).
        sub.fieldUint8('MST Format Selector');
        sub.fieldString('MST Configuration Name', 32);
        sub.fieldUint16('MST Revision Level');
        sub.fieldBytes('MST Configuration Digest (MD5)', 16);

        // CIST fields (13 bytes; 51 + 13 = 64 bytes fixed).
        sub.fieldUint32('CIST Internal Root Path Cost');
        parseBridgeIdentifier(sub, 'CIST Bridge Identifier');
        sub.fieldUint8('CIST Remaining Hops');

        // MSTI records: n x 16 bytes after the fixed MST configuration.
        let mstiIndex = 1;
        while (sub.remaining >= 16) {
          parseMstiRecord(sub, mstiIndex);
          mstiIndex++;
        }
        if (sub.remaining > 0) {
          markTruncated(`MSTP MSTI records truncated: ${sub.remaining} trailing byte(s) present (not a full 16-byte MSTI record)`);
          const restOffset = sub.absoluteOffset;
          const rest = sub.readRemaining();
          sub.customField(
            'MST Extension Trailing Bytes',
            rest,
            `${rest.length} bytes (not a full 16-byte MSTI record)`,
            restOffset,
            rest.length,
            { isError: true, tags: ['Malformed'] },
          );
        }
      }

      // Copy collected MSTP/CIST/MSTI fields from the bounded sub-reader back into the layer.
      for (const f of sub.fields) {
        reader.addField(f);
      }
    }
  }

  const headerLength = reader.cursor - initialCursor;
  const protocolName = STP_PROTO_VERSIONS[version]?.split(' ')[0] || 'STP';
  const summary = `${protocolName}, Root: ${rootId.priority} / ${rootId.extId} / ${rootId.mac}, Cost: ${rootPathCost}, Bridge: ${bridgeId.priority} / ${bridgeId.extId} / ${bridgeId.mac}`;

  return {
    id: `layer_stp_${startOffset}`,
    protocol: protocolName,
    layerCategory: 'Link',
    summary,
    headerLength,
    offset: startOffset,
    length: headerLength,
    fields: reader.fields,
    payload: null,
    nextProtocol: null,
    docKey: 'cd_feature_mstp_message_format',
    color: '#f59e0b',
    truncated: truncated ? true : undefined,
    warnings: warnings.length > 0 ? warnings : undefined,
  };
}

// Registration.
registry.register('stp', parseSTP, ['rstp', 'mstp', 'bpdu', 'spanning-tree']);
