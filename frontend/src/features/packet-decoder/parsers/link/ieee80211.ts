// frontend/src/features/packet-decoder/parsers/link/ieee80211.ts
// IEEE 802.11 MAC frame header parser (DLT 105, no radiotap).
// Control, Management and Data frames use different header lengths: the
// parser determines the exact header from Frame Control + subtype before
// reading, so control frames (ACK/CTS/RTS/...) and HT-Control-bearing
// management/data frames are framed correctly.
import type { ParsedField, ParsedLayer, ParseContext, ProtocolRef } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, toHex } from '../../engine/utils';

type NextProto = ProtocolRef | string | null;

function hx(value: number, width: number): string {
  const raw = toHex(value, width);
  return '0x' + (raw.startsWith('0x') ? raw.slice(2) : raw);
}

const FRAME_TYPE_NAMES: Record<number, string> = {
  0: 'Management',
  1: 'Control',
  2: 'Data',
  3: 'Extension',
};

/** Basic IEEE 802.11 MAC header parser. */
export function parseIEEE80211(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 2) return null;

  // Peek the Frame Control field (little-endian) first so the exact required
  // header length is known before reading.
  const fc0 = reader.peekUint8(0);
  const fc1 = reader.peekUint8(1);
  const protocolVersion = fc0 & 0x03;
  const frameType = (fc0 >> 2) & 0x03;
  const subtype = (fc0 >> 4) & 0x0f;
  const toDS = (fc1 & 0x01) !== 0;
  const fromDS = (fc1 & 0x02) !== 0;
  const moreFrag = (fc1 & 0x04) !== 0;
  const retry = (fc1 & 0x08) !== 0;
  const pwrMgmt = (fc1 & 0x10) !== 0;
  const moreData = (fc1 & 0x20) !== 0;
  const protectedFrame = (fc1 & 0x40) !== 0;
  const order = (fc1 & 0x80) !== 0;

  const isControl = frameType === 1;
  const isManagement = frameType === 0;
  const isData = frameType === 2;
  // Address 4 / QoS / HT Control are Data-frame fields; management flags use
  // the same octet for other purposes and never carry Address 4.
  const hasAddr4 = isData && toDS && fromDS;
  const hasQos = isData && (subtype & 0x08) !== 0;
  // Control subtype 12 (CTS) / 13 (ACK) end after RA; subtypes 8/9/10/11/14/15
  // always carry RA + TA. Other control subtypes are at least RA (10 bytes).
  const controlRaOnly = isControl && (subtype === 12 || subtype === 13);
  const controlHasTa = isControl
    && (subtype === 8 || subtype === 9 || subtype === 10 || subtype === 11 || subtype === 14 || subtype === 15);
  let requiredHeader: number;
  if (isControl) requiredHeader = controlRaOnly ? 10 : (controlHasTa ? 16 : 10);
  else if (isData) requiredHeader = 24 + (hasAddr4 ? 6 : 0) + (hasQos ? 2 : 0);
  else requiredHeader = 24; // Management (24-byte base) / Extension fallback
  if (reader.remaining < requiredHeader) return null;

  const startOffset = reader.absoluteOffset;
  const initialCursor = reader.cursor;

  // Frame Control (2 bytes, little-endian): Version/Type/Subtype + Flags.
  const fcOffset = reader.absoluteOffset;
  const fc = reader.readUint16LE();
  const fcChildren: ParsedField[] = [
    { name: 'Protocol Version', value: protocolVersion, displayValue: `${protocolVersion}`, offset: fcOffset, length: 2, bitOffset: 6, bitLength: 2 },
    { name: 'Type', value: frameType, displayValue: `${FRAME_TYPE_NAMES[frameType] ?? 'Unknown'} (${frameType})`, offset: fcOffset, length: 2, bitOffset: 4, bitLength: 2 },
    { name: 'Subtype', value: subtype, displayValue: `${subtype} (${hx(subtype, 2)})`, offset: fcOffset, length: 2, bitOffset: 0, bitLength: 4 },
    { name: 'To DS', value: toDS ? 1 : 0, displayValue: toDS ? '1 (to distribution system)' : '0', offset: fcOffset + 1, length: 1, bitOffset: 7, bitLength: 1 },
    { name: 'From DS', value: fromDS ? 1 : 0, displayValue: fromDS ? '1 (from distribution system)' : '0', offset: fcOffset + 1, length: 1, bitOffset: 6, bitLength: 1 },
    { name: 'More Fragments', value: moreFrag ? 1 : 0, displayValue: moreFrag ? '1' : '0', offset: fcOffset + 1, length: 1, bitOffset: 5, bitLength: 1 },
    { name: 'Retry', value: retry ? 1 : 0, displayValue: retry ? '1' : '0', offset: fcOffset + 1, length: 1, bitOffset: 4, bitLength: 1 },
    { name: 'Power Management', value: pwrMgmt ? 1 : 0, displayValue: pwrMgmt ? '1' : '0', offset: fcOffset + 1, length: 1, bitOffset: 3, bitLength: 1 },
    { name: 'More Data', value: moreData ? 1 : 0, displayValue: moreData ? '1' : '0', offset: fcOffset + 1, length: 1, bitOffset: 2, bitLength: 1 },
    { name: 'Protected Frame', value: protectedFrame ? 1 : 0, displayValue: protectedFrame ? '1 (encrypted)' : '0', offset: fcOffset + 1, length: 1, bitOffset: 1, bitLength: 1 },
    { name: 'Order', value: order ? 1 : 0, displayValue: order ? '1 (strictly ordered)' : '0', offset: fcOffset + 1, length: 1, bitOffset: 0, bitLength: 1 },
  ];
  reader.customField(
    'Frame Control',
    fc,
    `${FRAME_TYPE_NAMES[frameType] ?? 'Unknown'} / Subtype ${subtype} (${hx(fc, 4)})`,
    fcOffset,
    2,
    { description: 'IEEE 802.11 Frame Control field (little-endian)', children: fcChildren },
  );

  // Duration / ID (2 bytes, little-endian).
  reader.fieldUint16LE('Duration / ID', {
    displayValue: (v) => {
      if ((v & 0x8000) !== 0) return `${v & 0x7fff} (${hx(v, 4)}, fixed ID / PS-Poll)`;
      return `${v} us (${hx(v, 4)})`;
    },
    description: 'Duration / ID field (little-endian)',
  });

  const readHtControl = (): void => {
    reader.fieldUint32LE('HT Control', {
      displayValue: (v) => hx(v, 8),
      description: 'HT Control field (4 bytes, present when the Order bit is set)',
    });
  };

  const readSequenceControl = (): void => {
    // Sequence Control (2 bytes, little-endian): Fragment Number(4) + Sequence Number(12).
    const seqOffset = reader.absoluteOffset;
    const seqControl = reader.readUint16LE();
    const fragmentNumber = seqControl & 0x000f;
    const sequenceNumber = (seqControl >> 4) & 0x0fff;
    reader.customField(
      'Sequence Control',
      seqControl,
      `Sequence: ${sequenceNumber}, Fragment: ${fragmentNumber} (${hx(seqControl, 4)})`,
      seqOffset,
      2,
      {
        description: 'Sequence Control field: Fragment Number (4 bits) + Sequence Number (12 bits)',
        children: [
          { name: 'Fragment Number', value: fragmentNumber, displayValue: `${fragmentNumber}`, offset: seqOffset, length: 1, bitOffset: 4, bitLength: 4 },
          { name: 'Sequence Number', value: sequenceNumber, displayValue: `${sequenceNumber}`, offset: seqOffset, length: 2, bitOffset: 8, bitLength: 12 },
        ],
      },
    );
  };

  let address1: string;
  let address2 = '';
  if (isControl) {
    // Control frames: RA is always present; RA-only subtypes stop at 10 bytes.
    address1 = reader.fieldMac('Address 1 (RA)', 'Receiver address');
    const hasTa = controlHasTa || (!controlRaOnly && reader.remaining >= 6);
    if (hasTa) {
      address2 = reader.fieldMac('Address 2 (TA)', 'Transmitter address');
    }
  } else {
    // Address 1-3 (6 bytes each).
    address1 = reader.fieldMac('Address 1 (RA)', 'Receiver address');
    address2 = reader.fieldMac('Address 2 (TA)', 'Transmitter address');
    reader.fieldMac('Address 3 (DA/SA/BSSID)', 'Destination / source / BSSID address');
    readSequenceControl();
    if (isData) {
      if (hasAddr4) {
        reader.fieldMac('Address 4', 'Optional address present when ToDS=1 and FromDS=1');
      }
      if (hasQos) {
        reader.fieldUint16LE('QoS Control', {
          displayValue: (v) => hx(v, 4),
          description: 'Quality of Service Control field (present on QoS Data frames)',
        });
      }
      // HT Control is present on QoS Data frames when Order is set and 4
      // bytes remain after the QoS Control field.
      if (hasQos && order && reader.remaining >= 4) readHtControl();
    } else if (isManagement) {
      // Management frames add an optional 4-byte HT Control when Order is set.
      if (order && reader.remaining >= 4) readHtControl();
    }
  }

  const headerLength = reader.cursor - initialCursor;
  const payloadOffset = reader.absoluteOffset;
  const payloadBytes = reader.readRemaining();
  const payload = payloadBytes.length > 0 ? payloadBytes : null;

  if (isControl && payloadBytes.length > 0) {
    // Control frames that carry fields after RA/TA expose them verbatim.
    reader.customField(
      'Control Payload',
      bytesToHex(payloadBytes),
      bytesToHex(payloadBytes),
      payloadOffset,
      payloadBytes.length,
      { description: 'Remaining control-frame bytes after the control header' },
    );
  }

  let nextProtocol: NextProto = null;
  // Only unencrypted Data frames carry an LLC/SNAP payload. Protected frames
  // contain ciphertext, which must never be dispatched to the LLC parser.
  if (
    isData &&
    !protectedFrame &&
    payloadBytes.length >= 3 &&
    payloadBytes[0] === 0xaa &&
    payloadBytes[1] === 0xaa &&
    payloadBytes[2] === 0x03
  ) {
    nextProtocol = 'llc';
  }

  context.l2Protocol = 'ieee80211';
  context.metadata['ieee80211'] = {
    version: protocolVersion,
    type: frameType,
    subtype,
    toDS,
    fromDS,
    protected: protectedFrame,
  };

  const typeName = FRAME_TYPE_NAMES[frameType] ?? 'Unknown';
  const addrSummary = address2 !== '' ? `${address1} -> ${address2}` : address1;
  return {
    id: `layer_ieee80211_${startOffset}`,
    protocol: 'IEEE 802.11',
    layerCategory: 'Link',
    summary: `IEEE 802.11 ${typeName} frame (Subtype ${subtype}, ToDS=${toDS ? 1 : 0}, FromDS=${fromDS ? 1 : 0}), ${addrSummary}`,
    headerLength,
    offset: startOffset,
    length: headerLength + payloadBytes.length,
    fields: reader.fields,
    payload,
    payloadOffset,
    nextProtocol,
    color: '#3b82f6',
    truncated: reader.truncated ? true : undefined,
  };
}

// Registration (DLT 105 is mapped in the engine registry).
registry.register('ieee80211', parseIEEE80211, ['802.11', 'wifi', 'ieee-80211']);
