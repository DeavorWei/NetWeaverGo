// frontend/src/features/packet-decoder/parsers/link/gvrp.ts
/**
 * GVRP (GARP VLAN Registration Protocol, IEEE 802.1Q Annex) parser - Phase 3C.
 *
 * Fixes the legacy bugs: `vid === 0` no longer treated as falsy (priority
 * tag VID 0 is kept), LeaveAll attributes (attrLen 2, no VID) decode
 * cleanly, malformed attribute lengths never desynchronise the outer
 * message loop, and the `Attribute Type` field (1 = VLAN Identifier) is
 * emitted for every GARP message.
 */
import type { ParsedField, ParsedLayer, ParseContext } from '../../engine/types';
import { PacketReader } from "../../engine/PacketReader";
import { registry } from "../../engine/registry";
import { toHex } from "../../engine/utils";

/** GARP attribute event types. */
export const GARP_EVENTS: Record<number, string> = {
  0: 'LeaveAll',
  1: 'JoinEmpty',
  2: 'JoinIn',
  3: 'LeaveEmpty',
  4: 'LeaveIn',
  5: 'Empty',
};

/**
 * GVRP parser. Registered as `gvrp`; normally reached by manual
 * Decode-As (or dispatch from an LLC/802.1Q carrying layer).
 */
export function parseGVRP(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 2) return null;
  const startOffset = reader.absoluteOffset;
  const fields: ParsedField[] = [];
  const vlans: number[] = [];

  // Protocol ID (2 bytes, 0x0001 = GARP).
  const protoOffset = reader.absoluteOffset;
  const protoId = reader.readUint16();
  fields.push({
    name: 'Protocol ID',
    value: protoId,
    displayValue: toHex(protoId, 4) + (protoId === 0x0001 ? " (GARP)" : " (unknown)"),
    offset: protoOffset,
    length: 2,
  });

  let desync = false;
  while (reader.remaining > 0 && !desync) {
    const msgStart = reader.absoluteOffset;
    const attrType = reader.peekUint8(0);
    if (attrType === 0x00) {
      reader.skip(1);
      fields.push({
        name: 'End of GARP PDU',
        value: 0,
        displayValue: "0x00 (End Mark)",
        offset: msgStart,
        length: 1,
      });
      break;
    }
    reader.skip(1);
    const attrTypeName = attrType === 1 ? "VLAN Identifier" : "Attribute Type " + attrType;
    fields.push({
      name: 'Attribute Type',
      value: attrType,
      displayValue: attrType === 1 ? '1 (VLAN Identifier)' : String(attrType),
      description: 'GARP message attribute type (1 = VLAN Identifier per IEEE 802.1Q GVRP)',
      offset: msgStart,
      length: 1,
    });

    // Attribute list for this message.
    while (reader.remaining > 0) {
      const attrStart = reader.absoluteOffset;
      const attrLen = reader.peekUint8(0);
      if (attrLen === 0x00) {
        reader.skip(1);
        fields.push({
          name: 'End of Attribute List',
          value: 0,
          displayValue: "0x00 (End Mark)",
          offset: attrStart,
          length: 1,
        });
        break;
      }
      if (attrLen < 2 || attrLen > reader.remaining) {
        // Malformed length: consume the rest as an error field and stop the
        // whole walk - continuing the outer loop would desynchronise it.
        const rest = reader.readRemaining();
        fields.push({
          name: "Malformed GARP Attribute (" + attrTypeName + ")",
          value: attrLen,
          displayValue: "Attribute length " + attrLen + " is invalid against " + rest.length + " remaining bytes",
          offset: attrStart,
          length: rest.length,
          isError: true,
          tags: ["Malformed"],
        });
        desync = true;
        break;
      }
      reader.skip(1);
      const eventOffset = reader.absoluteOffset;
      const event = reader.readUint8();
      const eventName = GARP_EVENTS[event] ?? "Event " + event;

      // VID is present for events other than LeaveAll (attrLen === 2).
      let vid: number | undefined;
      if (attrLen >= 4 && reader.remaining >= 2) {
        vid = reader.readUint16();
        vlans.push(vid);
      }
      // Skip any leftover bytes inside this attribute.
      const consumed = reader.absoluteOffset - attrStart;
      if (consumed < attrLen) reader.skip(attrLen - consumed);

      const children: ParsedField[] = [
        { name: 'Attribute Length', value: attrLen, displayValue: attrLen + ' bytes', offset: attrStart, length: 1 },
        { name: 'Attribute Event', value: event, displayValue: event + ' (' + eventName + ')', offset: eventOffset, length: 1 },
      ];
      if (vid !== undefined) {
        children.push({
          name: 'VLAN ID',
          value: vid,
          displayValue: String(vid) + (vid === 0 ? " (Priority Tag)" : ""),
          offset: eventOffset + 1,
          length: 2,
        });
      }
      fields.push({
        name: "GARP Attribute: " + attrTypeName + " / " + eventName,
        value: vid !== undefined ? vid : event,
        displayValue: vid !== undefined ? eventName + ", VID: " + vid : eventName,
        offset: attrStart,
        length: attrLen,
        children,
      });
    }
  }

  const headerLength = reader.absoluteOffset - startOffset;
  context.l2Protocol = "gvrp";

  const summary = "GVRP" + (vlans.length > 0 ? ", VLANs: " + vlans.join(", ") : ", no VLAN registrations");
  return {
    id: "layer_gvrp_" + startOffset,
    protocol: 'GVRP',
    layerCategory: 'Link',
    summary,
    headerLength,
    offset: startOffset,
    length: headerLength,
    fields,
    payload: null,
    docKey: 'cd_feature_eth_gvrp',
    color: '#0284c7',
    truncated: reader.truncated || desync ? true : undefined,
    warnings: desync ? ["GVRP attribute list malformed, decoding stopped cleanly"] : undefined,
  };
}

// Register the GVRP parser ('gvrp'; 802.1Q payloads dispatch by name).
registry.register('gvrp', parseGVRP, ['garp', 'garp-vlan', 'gvrp-vid']);