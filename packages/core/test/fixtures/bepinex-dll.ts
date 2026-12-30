import type { BepPlugin } from '../../src/mods/bepinex-metadata.ts';

// Inert PE/CLI headers and metadata, with no method bodies or entry point.
const join = (...parts: Uint8Array[]) => Buffer.concat(parts);
const word = (value: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(value); return b; };
const dword = (value: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(value); return b; };
const padded = (b: Buffer) => join(b, Buffer.alloc((-b.length) & 3));
const compressed = (n: number) => n < 128 ? Buffer.from([n])
  : n < 16384 ? Buffer.from([0x80 | (n >>> 8), n])
  : Buffer.from([0xc0 | (n >>> 24), n >>> 16, n >>> 8, n]);
const sized = (b: Buffer) => join(compressed(b.length), b);
const text = (s: string) => sized(Buffer.from(s, 'utf8'));

interface Options {
  pePlus?: boolean;
  wideHeaps?: boolean;
  wideTables?: boolean;
  assembly?: string;
  major?: number;
  base?: string;
  enumName?: string;
  displayName?: string;
  signature?: number[];
  flags?: number;
  pluginValue?: Buffer;
  owner?: number;
  duplicate?: boolean;
}

export function makeBepDll(plugins: BepPlugin[], opts: Options = {}): Buffer {
  const wide = opts.wideHeaps || opts.wideTables;
  const tagged = opts.wideTables ? dword : word;
  const index = wide ? dword : word;
  let stringPos = wide ? 65536 : 1, blobPos = stringPos;
  const strings: Buffer[] = [Buffer.alloc(stringPos)], blobs: Buffer[] = [Buffer.alloc(blobPos)];
  const str = (s: string) => {
    if (!s) return index(0);
    const pos = stringPos;
    const field = Buffer.from(s + '\0');
    strings.push(field);
    stringPos += field.length;
    return index(pos);
  };
  const blob = (b: Buffer) => {
    const pos = blobPos;
    const field = sized(b);
    blobs.push(field);
    blobPos += field.length;
    return index(pos);
  };
  const tables = new Map<number, Buffer[]>();
  function row(table: number, ...fields: Buffer[]) {
    const rows = tables.get(table) ?? [];
    rows.push(join(...fields));
    tables.set(table, rows);
  }
  row(0, word(0), str('Sample.dll'), word(1), dword(0));
  // TypeRefs 1..4 resolve to AssemblyRef 1. DependencyFlags is nested in TypeRef 3.
  for (const name of [opts.base ?? 'BaseUnityPlugin', 'BepInPlugin', 'BepInDependency', 'BepInIncompatibility']) {
    row(1, tagged(6), str(name), str('BepInEx'));
  }
  row(1, tagged(15), str(opts.enumName ?? 'DependencyFlags'), str(''));
  row(2, dword(0), str('<Module>'), str(''), tagged(0), word(1), word(1));
  function ctor(type: number, signature: number[]) {
    row(10, tagged(type * 8 + 1), str('.ctor'), blob(Buffer.from(signature)));
  }
  ctor(2, opts.signature ?? [0x20, 3, 1, 14, 14, 14]);
  ctor(3, [0x20, 2, 1, 14, 14]);
  ctor(3, [0x20, 2, 1, 14, 0x11, 5 * 4 + 1]);
  ctor(4, [0x20, 1, 1, 14]);
  if (opts.wideTables) {
    // Exactly 16384 TypeRefs and 8192 MemberRefs. This widens every
    // relevant coded index, even references to the first few records.
    const ns = str('Unused'), method = str('.ctor'), signature = blob(Buffer.from([0x20, 0, 1]));
    for (let i = 6; i <= 16384; i++) {
      row(1, tagged(6), str('Extra' + i), ns);
      if (i <= 8193) row(10, tagged(i * 8 + 1), method, signature);
    }
  }
  for (const [i, plugin] of plugins.entries()) {
    row(2, dword(0x100001), str('Sample' + i), str('Tests'), tagged(5), word(1), word(1));
    function attribute(member: number, ...values: Buffer[]) {
      const value = join(word(1), ...values, word(0));
      row(12, tagged(opts.owner ?? ((i + 2) * 32 + 3)), tagged(member * 8 + 3),
        blob(member === 1 && opts.pluginValue ? opts.pluginValue : value));
    }
    // Constructor order is intentionally unrelated to the plugin header.
    for (const dep of plugin.requires) {
      if (dep.min !== undefined) attribute(2, text(dep.id), text(dep.min));
      else attribute(3, text(dep.id), dword(opts.flags ?? (dep.optional ? 2 : 1)));
    }
    for (const conflict of plugin.conflicts) attribute(4, text(conflict));
    attribute(1, text(plugin.id), text(opts.displayName ?? '테스트'), text(plugin.version));
    if (opts.duplicate) attribute(1, text(plugin.id), text('duplicate'), text(plugin.version));
  }
  row(32, dword(0x8004), word(1), Buffer.alloc(10), index(0), str('Sample'), str(''));
  row(35, word(opts.major ?? 5), word(4), word(23), word(5), dword(0), index(0),
    str(opts.assembly ?? 'BepInEx'), str(''), index(0));
  const ordered = [...tables.entries()].sort(([a], [b]) => a - b);
  const valid = Buffer.alloc(8);
  for (const [id] of ordered) valid[id >> 3] = valid[id >> 3]! | (1 << (id & 7));
  const counts = ordered.map(([, rows]) => dword(rows.length));
  const rows = ordered.flatMap(([, data]) => data);
  const tableStream = join(dword(0), Buffer.from([2, 0, wide ? 5 : 0, 1]), valid,
    dword(1 << 12), dword(0), ...counts, Buffer.concat(rows));
  const streams = [
    ['#~', padded(tableStream)], ['#Strings', padded(Buffer.concat(strings))], ['#Blob', padded(Buffer.concat(blobs))],
    ['#GUID', Buffer.alloc(16, 1)], ['#US', Buffer.alloc(4)],
  ] as const;
  const version = padded(Buffer.from('v4.0.30319\0'));
  const header = join(dword(0x424a5342), word(1), word(1), dword(0), dword(version.length),
    version, word(0), word(streams.length));
  const names = streams.map(([name]) => padded(Buffer.from(name + '\0')));
  let offset = header.length + names.reduce((sum, name) => sum + 8 + name.length, 0);
  const directory = streams.map(([, bytes], i) => {
    const entry = join(dword(offset), dword(bytes.length), names[i]!);
    offset += bytes.length;
    return entry;
  });
  const metadata = join(header, ...directory, ...streams.map(([, bytes]) => bytes));
  const bodySize = Math.ceil((72 + metadata.length) / 512) * 512;
  const image = Buffer.alloc(512 + bodySize);
  image.writeUInt16LE(0x5a4d);
  image.writeUInt32LE(128, 60);
  image.writeUInt32LE(0x4550, 128);
  image.writeUInt16LE(opts.pePlus ? 0x8664 : 0x14c, 132);
  image.writeUInt16LE(1, 134);
  const optional = 152, length = opts.pePlus ? 240 : 224;
  image.writeUInt16LE(length, 148);
  image.writeUInt16LE(0x2002, 150);
  image.writeUInt16LE(opts.pePlus ? 0x20b : 0x10b, optional);
  image.writeUInt32LE(8192, optional + 32);
  image.writeUInt32LE(512, optional + 36);
  image.writeUInt32LE(512, optional + 60);
  const section = optional + length;
  image.writeUInt32LE(16, section - 132);
  image.writeUInt32LE(8192, section - 16);
  image.writeUInt32LE(72, section - 12);
  image.write('.text', section);
  image.writeUInt32LE(bodySize, section + 8);
  image.writeUInt32LE(8192, section + 12);
  image.writeUInt32LE(bodySize, section + 16);
  image.writeUInt32LE(512, section + 20);
  image.writeUInt32LE(72, 512);
  image.writeUInt16LE(2, 516);
  image.writeUInt16LE(5, 518);
  image.writeUInt32LE(8192 + 72, 520);
  image.writeUInt32LE(metadata.length, 524);
  image.writeUInt32LE(1, 528);
  metadata.copy(image, 584);
  return image;
}
