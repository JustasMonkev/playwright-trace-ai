import { writeFileSync } from "node:fs";
import { crc32, deflateRawSync } from "node:zlib";

export type ZipMembers = ReadonlyArray<readonly [string, string | Uint8Array]> | Readonly<Record<string, string | Uint8Array>>;

export function writeZip(path: string, members: ZipMembers, method: 0 | 8 = 8): void {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, value] of Array.isArray(members) ? members : Object.entries(members)) {
    const nameBytes = Buffer.from(name, "utf8");
    const data = Buffer.from(value);
    const body = method === 8 ? deflateRawSync(data) : data;
    const flags = /^[\x20-\x7e]*$/u.test(name) ? 0 : 0x800;
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(flags, 2);
    common.writeUInt16LE(method, 4);
    common.writeUInt16LE(0x21, 8);
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(body.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(nameBytes.length, 22);
    const tail = Buffer.alloc(16);
    tail.writeUInt32LE((0o100644 << 16) >>> 0, 8);
    tail.writeUInt32LE(offset, 12);
    locals.push(Buffer.from("PK\x03\x04", "latin1"), common, nameBytes, body);
    centrals.push(Buffer.from("PK\x01\x02\x14\x03", "latin1"), common, tail.subarray(2), nameBytes);
    offset += 30 + nameBytes.length + body.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.write("PK\x05\x06", "latin1");
  end.writeUInt16LE(centrals.length / 4, 8);
  end.writeUInt16LE(centrals.length / 4, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  writeFileSync(path, Buffer.concat([...locals, directory, end]));
}
