// frontend/src/features/packet-decoder/parsers/link/llc.ts
// IEEE 802.2 LLC / SNAP / Novell NetWare 802.3 Raw parser.
// Runs on the 802.3 frame body handed over by the Ethernet header layer
// (MACs already emitted there), or on a full 802.3 frame bounded via
// context.metadata['frameLength'].
import type { ParsedLayer, ParseContext, ProtocolRef } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, toHex } from '../../engine/utils';

type NextProto = ProtocolRef | string | null;

function hx(value: number, width: number): string {
  const raw = toHex(value, width);
  return '0x' + (raw.startsWith('0x') ? raw.slice(2) : raw);
}

/** IEEE 802.2 LSAP names (even address part). */
export const SAP_NAMES: Record<number, string> = {
  0x00: 'Null LSAP',
  0x02: 'Individual LLC Sublayer Management',
  0x03: 'Group LLC Sublayer Management',
  0x04: 'SNA Path Control',
  0x05: 'SNA Path Control',
  0x06: 'IPv4 (Internet Protocol v4)',
  0x08: 'SNA',
  0x0c: 'SNA',
  0x42: 'STP (Spanning Tree Protocol BPDU)',
  0x5e: 'ISI IP',
  0x7f: 'ISO 802.2',
  0x80: 'X.25 over LLC2',
  0x86: 'NBS Internet',
  0x8e: 'PROWAY (IEC955) Network Management',
  0x98: 'ARPANET Address Resolution Protocol',
  0xaa: 'SNAP (SubNetwork Access Protocol)',
  0xbc: 'Banyan VINES',
  0xe0: 'Novell NetWare IPX',
  0xf0: 'IBM NetBIOS',
  0xf4: 'IBM LAN Management',
  0xf8: 'IBM Remote Program Load (RPL)',
  0xfa: 'Ungermann-Bass',
  0xfe: 'ISO Network Layer (IS-IS / CLNP / ES-IS)',
  0xff: 'Global / Broadcast LSAP',
};

export const SNAP_OUI_NAMES: Record<string, string> = {
  '000000': 'Encapsulated Ethernet (RFC 1042)',
  '00000c': 'Cisco Systems',
  '0080c2': 'IEEE 802.1 / Bridged Protocols (RFC 2684)',
  '00e02b': 'Huawei / Extreme (RRPP)',
  '000081': 'Nortel Networks',
  '000142': 'Cisco Systems (Alteon)',
};

const CISCO_PIDS: Record<number, string> = {
  0x010b: 'PVST+ / RPVST+ BPDU',
  0x010c: 'VLAN Bridge BPDU',
  0x2000: 'CDP (Cisco Discovery Protocol)',
  0x2004: 'DTP (Dynamic Trunking Protocol)',
  0x0104: 'PAgP (Port Aggregation Protocol)',
  0x200a: 'UDLD (UniDirectional Link Detection)',
  0x0103: 'CGMP (Cisco Group Management Protocol)',
};

/** GVRP/MVRP BPDU destination MAC (01:80:C2:00:00:21). */
const GVRP_DST_MAC = '01:80:c2:00:00:21';

/**
 * IEEE 802.2 LLC / SNAP / Novell Raw parser over an 802.3 frame body.
 */
export function parseLLC(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  // Respect the 802.3 declared frame length so Ethernet padding never reaches
  // STP / IS-IS when we are handed a full 802.3 frame.
  const metaFrameLen = context.metadata['frameLength'];
  const declared = typeof metaFrameLen === 'number' && metaFrameLen >= 0 ? metaFrameLen : null;
  const bodyLen = declared !== null && reader.remaining > declared ? Math.min(declared, reader.remaining) : reader.remaining;
  if (bodyLen < 3) {
    return null;
  }

  const startOffset = reader.absoluteOffset;
  const initialCursor = reader.cursor;
  const body = reader.createSubReader(bodyLen);

  // Novell NetWare 802.3 Raw: payload begins with the IPX checksum 0xFFFF.
  // The 2-byte marker is emitted explicitly and stripped from the payload so
  // the layer is never a meaningless zero-byte header with empty fields.
  if (body.remaining >= 2 && body.peekUint16() === 0xffff) {
    const markerOffset = body.absoluteOffset;
    const marker = body.readUint16();
    body.customField(
      'IPX Checksum / NetWare Raw Marker',
      marker,
      '0xFFFF (Novell 802.3 Raw marker / IPX checksum)',
      markerOffset,
      2,
      { description: 'Novell NetWare 802.3 Raw frames begin their data field with the fixed 2-byte 0xFFFF IPX checksum marker' },
    );
    const rawPayload = body.readRemaining();
    alignParent(reader, initialCursor, bodyLen);
    return {
      id: `layer_novell_raw_${startOffset}`,
      protocol: 'Novell NetWare 802.3 Raw',
      layerCategory: 'Link',
      summary: `Novell NetWare 802.3 Raw (IPX), ${rawPayload.length} bytes`,
      headerLength: 2,
      offset: startOffset,
      length: 2 + rawPayload.length,
      fields: body.fields,
      payload: rawPayload,
      payloadOffset: markerOffset + 2,
      nextProtocol: 'ipx',
      docKey: 'cd_feature_eth_netware',
      color: '#eab308',
    };
  }

  if (body.remaining < 3) {
    alignParent(reader, initialCursor, bodyLen);
    return null;
  }

  // 1. DSAP (1 byte).
  const dsapOffset = body.absoluteOffset;
  const rawDsap = body.readUint8();
  const dsapValue = rawDsap & 0xfe;
  const dsapIgBit = rawDsap & 0x01;
  const dsapName = SAP_NAMES[dsapValue] || `Unknown SAP (${hx(dsapValue, 2)})`;
  body.customField('DSAP', rawDsap, `${dsapName} (${hx(rawDsap, 2)})`, dsapOffset, 1, {
    description: 'Destination Service Access Point',
    children: [
      {
        name: 'DSAP Value',
        value: dsapValue,
        displayValue: `${dsapName} (${hx(dsapValue, 2)})`,
        offset: dsapOffset,
        length: 1,
        bitOffset: 0,
        bitLength: 7,
      },
      {
        name: 'IG Bit (Individual/Group SAP)',
        value: dsapIgBit,
        displayValue: dsapIgBit === 0 ? '0 (Individual DSAP)' : '1 (Group DSAP)',
        offset: dsapOffset,
        length: 1,
        bitOffset: 7,
        bitLength: 1,
      },
    ],
  });

  // 2. SSAP (1 byte).
  const ssapOffset = body.absoluteOffset;
  const rawSsap = body.readUint8();
  const ssapValue = rawSsap & 0xfe;
  const ssapCrBit = rawSsap & 0x01;
  const ssapName = SAP_NAMES[ssapValue] || `Unknown SAP (${hx(ssapValue, 2)})`;
  body.customField('SSAP', rawSsap, `${ssapName} (${hx(rawSsap, 2)})`, ssapOffset, 1, {
    description: 'Source Service Access Point',
    children: [
      {
        name: 'SSAP Value',
        value: ssapValue,
        displayValue: `${ssapName} (${hx(ssapValue, 2)})`,
        offset: ssapOffset,
        length: 1,
        bitOffset: 0,
        bitLength: 7,
      },
      {
        name: 'CR Bit (Command/Response)',
        value: ssapCrBit,
        displayValue: ssapCrBit === 0 ? '0 (Command)' : '1 (Response)',
        offset: ssapOffset,
        length: 1,
        bitOffset: 7,
        bitLength: 1,
      },
    ],
  });

  // 3. Control field (1 byte for U-frames, 2 bytes for I/S-frames).
  const ctrlOffset = body.absoluteOffset;
  const firstCtrl = body.readUint8();
  let controlType = 'U-Frame (Unnumbered)';
  let controlLen = 1;
  let controlVal = firstCtrl;
  if ((firstCtrl & 0x03) === 0x03) {
    controlType = firstCtrl === 0x03 ? 'Unnumbered Information (UI)' : `U-Frame (${hx(firstCtrl, 2)})`;
  } else if (body.remaining >= 1) {
    const secondCtrl = body.readUint8();
    controlLen = 2;
    controlVal = (firstCtrl << 8) | secondCtrl;
    controlType = (firstCtrl & 0x01) === 0x00 ? 'I-Frame (Information Transfer)' : 'S-Frame (Supervisory)';
  }
  body.customField('Control Field', controlVal, `${controlType} (${hx(controlVal, controlLen * 2)})`, ctrlOffset, controlLen, {
    description: 'LLC control field (8-bit / 16-bit)',
  });

  let nextProtocol: NextProto = null;
  let isSnap = false;
  let snapOuiUpper = '';
  let lanFcsLen = 0;

  if (dsapValue === 0xaa && ssapValue === 0xaa && firstCtrl === 0x03 && body.remaining >= 5) {
    // 4. SNAP: OUI (3 bytes) + PID (2 bytes).
    isSnap = true;
    const snapOffset = body.absoluteOffset;
    const ouiBytes = body.readBytes(3);
    const ouiHex = bytesToHex(ouiBytes).toLowerCase();
    snapOuiUpper = ouiHex.toUpperCase();
    const ouiName = SNAP_OUI_NAMES[ouiHex] || `Vendor OUI (${ouiHex.toUpperCase()})`;
    body.customField('Organizationally Unique Identifier (OUI)', ouiHex, `${ouiName} (${ouiHex.toUpperCase()})`, snapOffset, 3, {
      description: 'SNAP organizationally unique identifier (3 bytes)',
    });

    const pidOffset = body.absoluteOffset;
    const pid = body.readUint16();
    let pidDisplay = `${hx(pid, 4)}`;

    if (ouiHex === '000000') {
      // Encapsulated Ethernet: PID is a plain EtherType.
      pidDisplay = `EtherType: ${hx(pid, 4)}`;
      nextProtocol = { ns: 'ethertype', value: pid };
    } else if (ouiHex === '00000c') {
      pidDisplay = `${CISCO_PIDS[pid] || 'Cisco Proprietary'} (${hx(pid, 4)})`;
      if (pid === 0x010b || pid === 0x010c) nextProtocol = 'stp';
      else if (pid === 0x2000) nextProtocol = 'cdp';
    } else if (ouiHex === '0080c2') {
      // RFC 2684 bridged protocols.
      if (pid === 0x0001 || pid === 0x0007) {
        // Bridged Ethernet: PID 0x0001 retains the 4-byte LAN FCS, PID 0x0007
        // strips it. Both carry the RFC 2684 2-byte PAD before the MAC frame.
        let padLen = 0;
        if (body.remaining >= 2) {
          const padOffset = body.absoluteOffset;
          const pad = body.readBytes(2);
          padLen = pad.length;
          body.customField('Pad (RFC 2684 Bridged Ethernet)', bytesToHex(pad), `${padLen} bytes pad (${bytesToHex(pad)})`, padOffset, padLen, {
            description: 'RFC 2684 2-byte pad before the bridged Ethernet frame',
          });
        }
        pidDisplay = `Bridged Ethernet ${pid === 0x0001 ? 'with FCS' : 'without FCS'} (${hx(pid, 4)}${padLen > 0 ? ', pad ' + padLen + 'B' : ''})`;
        if (pid === 0x0001) lanFcsLen = 4;
        nextProtocol = 'ethernet';
      } else if (pid === 0x0002) {
        pidDisplay = `Bridged Protocol: 802.4 (${hx(pid, 4)}, not Ethernet)`;
      } else {
        pidDisplay = `Bridged Protocol (${hx(pid, 4)}, not Ethernet)`;
      }
    } else if (ouiHex === '00e02b') {
      // Huawei / Extreme: RRPP ring protocol.
      pidDisplay = `Huawei/Extreme OUI, PID ${hx(pid, 4)}`;
      if (pid === 0x00bb) nextProtocol = 'rrpp';
    }

    body.customField('Protocol ID (PID)', pid, pidDisplay, pidOffset, 2, {
      description: 'SNAP protocol identifier (2 bytes)',
    });
  } else if (dsapValue === 0x42) {
    // 802.1D/802.1w BPDU vs GVRP/MVRP BPDU (dst MAC 01:80:C2:00:00:21).
    const dstMacMeta = context.metadata['dstMac'];
    const dstMacStr = typeof dstMacMeta === 'string' ? dstMacMeta.toLowerCase() : '';
    nextProtocol = dstMacStr === GVRP_DST_MAC ? 'gvrp' : 'stp';
  } else if (dsapValue === 0xfe) {
    nextProtocol = 'isis';
  } else if (dsapValue === 0xe0) {
    nextProtocol = 'ipx';
  } else if (dsapValue === 0x06) {
    nextProtocol = { ns: 'ethertype', value: 0x0800 };
  }

  alignParent(reader, initialCursor, bodyLen);

  const headerLength = body.cursor;
  let payload = body.readRemaining();
  const coveredPayloadLength = payload.length;
  // PID 0x0001 carries the LAN FCS at the end of the bridged frame: strip it
  // from the payload handed to Ethernet and surface it as its own field.
  if (lanFcsLen > 0 && payload.length >= lanFcsLen) {
    const fcsOffset = startOffset + headerLength + payload.length - lanFcsLen;
    const fcsBytes = payload.subarray(payload.length - lanFcsLen);
    body.addField({
      name: 'LAN FCS (RFC 2684 Bridged Ethernet, PID 0x0001)',
      value: fcsBytes,
      displayValue: bytesToHex(fcsBytes, true),
      description: '4-byte LAN Frame Check Sequence retained by RFC 2684 PID 0x0001',
      offset: fcsOffset,
      length: lanFcsLen,
    });
    payload = payload.subarray(0, payload.length - lanFcsLen);
  }

  context.metadata['l2Protocol'] = isSnap ? 'snap' : 'llc';

  const protocolTitle = isSnap ? 'IEEE 802.3 SNAP' : 'IEEE 802.3 LLC';
  const summary = isSnap
    ? `IEEE 802.3 SNAP, OUI: ${snapOuiUpper}`
    : `IEEE 802.3 LLC, DSAP: ${dsapName} (${hx(dsapValue, 2)})`;

  return {
    id: `layer_llc_${startOffset}`,
    protocol: protocolTitle,
    layerCategory: 'Link',
    summary,
    headerLength,
    offset: startOffset,
    length: headerLength + coveredPayloadLength,
    fields: body.fields,
    payload,
    payloadOffset: startOffset + headerLength,
    nextProtocol,
    docKey: isSnap ? 'cd_feature_eth_snap' : 'cd_feature_eth_sap',
    color: '#06b6d4',
  };
}

/** Align the parent reader past the bounded body region. */
function alignParent(parent: PacketReader, baseCursor: number, len: number): void {
  const consumed = parent.cursor - baseCursor;
  if (consumed === 0) {
    parent.skip(len);
  } else if (consumed !== len) {
    parent.seek(baseCursor + len);
  }
}

// Registration.
registry.register('llc', parseLLC, ['snap', '802.2', '802.3', 'novell-raw', 'sap']);
