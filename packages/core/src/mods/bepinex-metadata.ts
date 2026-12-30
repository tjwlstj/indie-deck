/** Static declarations only. No assembly resolution, IL evaluation or plugin loading.
 * ECMA-335 II.22–25, BepInEx v5.4.23.5 BepInEx/Contract/Attributes.cs.
 * Deliberately incomplete metadata yields no verdict, never a partial list. */
export interface BepPlugin {
  id: string;
  version: string;
  requires: { id: string; min?: string; optional?: boolean }[];
  conflicts: string[];
}

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error('Unsupported metadata');
}

// Each cursor is confined to its own stream, row, signature or attribute.
class Reader {
  readonly data: Uint8Array;
  readonly view: DataView;
  pos = 0;

  constructor(data: Uint8Array) {
    this.data = data;
    this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  }
  get left() { return this.data.length - this.pos; }
  slice(offset: number, length: number) {
    check(offset >= 0 && length >= 0 && offset + length <= this.data.length);
    return this.data.subarray(offset, offset + length);
  }
  take(length: number) {
    const value = this.slice(this.pos, length);
    this.pos += length;
    return value;
  }
  byte() { return this.view.getUint8(this.pos++); }
  word() { const n = this.view.getUint16(this.pos, true); this.pos += 2; return n; }
  dword() { const n = this.view.getUint32(this.pos, true); this.pos += 4; return n; }
  index(width: number) { return width === 2 ? this.word() : this.dword(); }
  compressed() {
    const first = this.byte();
    if (first < 0x80) return first;
    if (first < 0xc0) {
      const n = (first & 0x3f) * 256 + this.byte();
      check(n >= 0x80);
      return n;
    }
    check(first < 0xe0);
    const n = ((first & 31) << 24) | (this.byte() << 16) | (this.byte() << 8) | this.byte();
    check(n >= 0x4000);
    return n;
  }
}

/** Map the two CLI directories only through unambiguous, file-backed sections. */
function metadataRoot(bytes: Uint8Array) {
  const pe = new Reader(bytes);
  check(pe.word() === 0x5a4d);
  pe.pos = pe.view.getUint32(60, true);
  check(pe.pos >= 64 && pe.dword() === 0x4550);
  pe.word(); // machine
  const count = pe.word();
  check(count > 0 && count <= 96);
  pe.pos += 12;
  const length = pe.word();
  check(pe.word() & 0x2000); // IMAGE_FILE_DLL
  const optional = new Reader(pe.take(length));
  const magic = optional.word();
  check(magic === 0x10b || magic === 0x20b);
  optional.pos = magic === 0x10b ? 92 : 108;
  const directories = optional.dword();
  check(directories >= 15 && directories * 8 <= optional.left);
  optional.pos += 14 * 8;
  const address = optional.dword(), size = optional.dword();
  check(size >= 72);
  const headerEnd = pe.pos + 40 * count;
  const sections: { rva: number; start: number; extent: number; raw: number }[] = [];
  for (let i = 0; i < count; i++) {
    const section = new Reader(pe.take(40));
    section.pos = 8;
    const virtual = section.dword(), rva = section.dword(), raw = section.dword(), start = section.dword();
    const extent = Math.max(virtual, raw);
    check(rva >= headerEnd && rva + extent <= 2 ** 32);
    check(!raw || (start >= headerEnd && start + raw <= bytes.length));
    for (const prior of sections) {
      check(prior.rva + prior.extent <= rva || rva + extent <= prior.rva);
      check(!raw || !prior.raw || prior.start + prior.raw <= start || start + raw <= prior.start);
    }
    sections.push({ rva, start, extent, raw });
  }
  function directory(at: number, n: number) {
    const section = sections.find(s => at >= s.rva && at + n <= s.rva + s.raw);
    check(section);
    return new Reader(pe.slice(section.start + at - section.rva, n));
  }
  const clr = directory(address, size);
  const cb = clr.dword();
  check(cb >= 72 && cb <= size);
  clr.pos = 8;
  const metadata = clr.dword(), metadataSize = clr.dword();
  check((clr.dword() & 1) && (address + size <= metadata || metadata + metadataSize <= address));
  return directory(metadata, metadataSize);
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
function readStreams(root: Reader) {
  check(root.dword() === 0x424a5342); // BSJB
  check(root.word() === 1 && root.word() === 1 && root.dword() === 0);
  const versionSize = root.dword();
  check(versionSize > 0 && versionSize <= 256 && versionSize % 4 === 0);
  check(root.take(versionSize).includes(0) && root.word() === 0);
  const count = root.word();
  check(count >= 4 && count <= 16);
  const streams = new Map<string, Uint8Array>();
  const ranges: [number, number][] = [];
  for (let i = 0; i < count; i++) {
    const start = root.dword(), size = root.dword();
    const begin = root.pos;
    while (root.byte() !== 0) check(root.pos - begin < 32);
    const name = utf8.decode(root.slice(begin, root.pos - begin - 1));
    root.pos = Math.ceil(root.pos / 4) * 4;
    check(start % 4 === 0 && !streams.has(name) && name !== '#-' && name !== '#JTD');
    streams.set(name, root.slice(start, size));
    if (size) ranges.push([start, start + size]);
  }
  let last = root.pos;
  for (const [start, end] of ranges.sort(([a], [b]) => a - b)) {
    check(start >= last);
    last = end;
  }
  const tables = streams.get('#~'), strings = streams.get('#Strings');
  const blobs = streams.get('#Blob'), guids = streams.get('#GUID');
  check(tables && strings && blobs && guids && guids.length >= 16 && guids.length % 16 === 0);
  check(strings[0] === 0 && blobs[0] === 0);
  return { tables, strings, blobs, guids };
}

// Order matters: the low bits of a coded index select one of these tables.
const hasAttribute = [6, 4, 1, 2, 8, 9, 10, 0, 14, 23, 20, 17, 26, 27, 32, 35, 38, 39, 40, 42, 44, 43];
const memberParent = [2, 1, 26, 6, 27];
const scope = [0, 26, 35, 1];

function tableLayout(streams: ReturnType<typeof readStreams>) {
  const reader = new Reader(streams.tables);
  check(reader.dword() === 0 && reader.byte() === 2 && reader.byte() === 0);
  const heaps = reader.byte();
  check((heaps & ~7) === 0);
  reader.byte();
  const valid = reader.take(8);
  reader.take(8); // Sorted is a hint only
  const counts: number[] = Array(45).fill(0);
  for (let i = 0; i < 64; i++) {
    if (!(valid[i >> 3]! & (1 << (i % 8)))) continue;
    check(i < counts.length);
    counts[i] = reader.dword();
  }
  check(counts[0] === 1 && counts[32] === 1 && counts[2]! >= 1 && counts[12]! <= 65536);
  const coded = (bits: number, ...ids: number[]) => ids.some(id => counts[id]! >= 2 ** (16 - bits)) ? 4 : 2;
  const idx = (id: number) => coded(0, id);
  const str = heaps & 1 ? 4 : 2, guid = heaps & 2 ? 4 : 2, blob = heaps & 4 ? 4 : 2;
  check((str === 4 || streams.strings.length <= 65536) && (blob === 4 || streams.blobs.length <= 65536));
  const resolution = coded(2, ...scope), extendsType = coded(2, 2, 1, 27);
  const member = coded(3, ...memberParent), parent = coded(5, ...hasAttribute);
  const constructor = coded(3, 6, 10), method = coded(1, 6, 10), implementation = coded(2, 38, 35, 39);
  // ECMA-335 II.22. Table IDs 0..44. Pointer and edit-and-continue
  // tables are unsupported in this compressed (#~) layout.
  const widths = [
    /* 00 Module */ 2 + str + guid * 3, resolution + str * 2, 4 + str * 2 + extendsType + idx(4) + idx(6),
    /* 03 FieldPtr */ 0, 2 + str + blob, 0, 8 + str + blob + idx(8), 0, 4 + str, idx(2) + extendsType,
    /* 10 MemberRef */ member + str + blob, 2 + coded(2, 4, 8, 23) + blob, parent + constructor + blob,
    /* 13 FieldMarshal */ coded(1, 4, 8) + blob, 2 + coded(2, 2, 6, 32) + blob, 6 + idx(2), 4 + idx(4),
    /* 17 StandAloneSig */ blob, idx(2) + idx(20), 0, 2 + str + extendsType, idx(2) + idx(23), 0,
    /* 23 Property */ 2 + str + blob, 2 + idx(6) + coded(1, 20, 23), idx(2) + method * 2, str, blob,
    /* 28 ImplMap */ 2 + coded(1, 4, 6) + str + idx(26), 4 + idx(4), 0, 0,
    /* 32 Assembly */ 16 + blob + str * 2, 4, 12, 12 + blob * 2 + str * 2,
    /* 36 AssemblyRefProcessor */ 4 + idx(35), 12 + idx(35), 4 + str + blob, 8 + str * 2 + implementation,
    /* 40 ManifestResource */ 8 + str + implementation, idx(2) * 2, 4 + coded(1, 2, 6) + str,
    /* 43 MethodSpec */ method + blob, idx(42) + extendsType,
  ];
  const offsets = widths.map((width, id) => {
    const offset = reader.pos;
    check(width || !counts[id]);
    reader.take(width * counts[id]!);
    return offset;
  });
  check(reader.left <= 4);
  const row = (id: number, rid: number) => {
    check(rid >= 1 && rid <= counts[id]!);
    const width = widths[id]!;
    return new Reader(reader.slice(offsets[id]! + (rid - 1) * width, width));
  };
  return { row, counts, str, blob, guid, resolution, extendsType, member, parent, constructor };
}

function readText(reader: Reader, maxBytes: number) {
  const size = reader.compressed();
  check(size <= maxBytes);
  return utf8.decode(reader.take(size));
}

function pluginId(value: Reader) {
  const id = readText(value, 128);
  check(/^[a-zA-Z0-9._-]+$/.test(id));
  return id;
}

function version(value: Reader) {
  const raw = readText(value, 43);
  check(/^\d{1,10}(?:\.\d{1,10}){1,3}$/.test(raw));
  const parts = raw.split('.').map(Number);
  check(parts.every(part => part <= 0x7fffffff));
  return parts.join('.');
}

function declarations(streams: ReturnType<typeof readStreams>): BepPlugin[] {
  const layout = tableLayout(streams);
  const { row, str, blob } = layout;
  const names = new Map<number, string>();
  const blobOffsets = new Set<number>();
  let decoded = 0;
  function name(reader: Reader) {
    const pos = reader.index(str);
    const known = names.get(pos);
    if (known !== undefined) return known;
    const data = streams.strings.subarray(pos, pos + 1025);
    const length = data.indexOf(0);
    check(length >= 0);
    decoded += length;
    check(decoded <= 2 * 1024 * 1024);
    const result = utf8.decode(data.subarray(0, length));
    names.set(pos, result);
    return result;
  }
  function binary(index: number) {
    check(index > 0 && index < streams.blobs.length);
    blobOffsets.add(index);
    const data = new Reader(streams.blobs);
    data.pos = index;
    const length = data.compressed();
    check(length <= 4096);
    return new Reader(data.take(length));
  }
  const moduleRow = row(0, 1);
  check(moduleRow.word() === 0 && name(moduleRow).length > 0);
  const mvid = moduleRow.index(layout.guid);
  check(mvid > 0 && mvid * 16 <= streams.guids.length);
  const moduleType = row(2, 1);
  moduleType.pos = 4;
  check(name(moduleType) === '<Module>' && !name(moduleType) && !moduleType.index(layout.extendsType));
  const manifest = row(32, 1);
  manifest.pos = 16 + blob;
  check(name(manifest).length > 0);

  function typeRef(rid: number) {
    const ref = row(1, rid);
    const resolution = ref.index(layout.resolution);
    const type = name(ref), ns = name(ref);
    if (resolution) row(scope[resolution & 3]!, resolution >>> 2);
    return { type, ns, resolution };
  }
  function assembly(resolution: number) {
    if ((resolution & 3) !== 2) return;
    const ref = row(35, resolution >>> 2);
    const major = ref.word();
    ref.pos = 12 + blob;
    if (name(ref) !== 'BepInEx') return;
    check(major === 5);
    return resolution >>> 2;
  }
  function directBase(rid: number, expectedAssembly: number) {
    const type = row(2, rid);
    check(rid !== 1 && !(type.dword() & 0xa0)); // no <Module>, abstract classes or interfaces
    check(name(type).length > 0);
    name(type); // resolve the enclosing namespace, including the empty namespace
    const base = type.index(layout.extendsType);
    check((base & 3) === 1); // unresolved intermediate classes are not inferred
    const ref = typeRef(base >>> 2);
    check(ref.type === 'BaseUnityPlugin' && ref.ns === 'BepInEx' && assembly(ref.resolution) === expectedAssembly);
  }

  type Group = { assembly: number; plugin?: Pick<BepPlugin, 'id' | 'version'> } & Pick<BepPlugin, 'requires' | 'conflicts'>;
  const groups = new Map<number, Group>();
  for (let i = 1; i <= layout.counts[12]!; i++) {
    const attribute = row(12, i);
    const parent = attribute.index(layout.parent);
    const ctor = attribute.index(layout.constructor);
    const valueIndex = attribute.index(blob);
    const typeId = parent >>> 5;
    row(hasAttribute[parent & 31]!, typeId);
    check((ctor & 7) === 2 || (ctor & 7) === 3);
    const member = row((ctor & 7) === 2 ? 6 : 10, ctor >>> 3);
    if ((parent & 31) !== 3 || (ctor & 7) !== 3) continue; // TypeDef + MemberRef only
    const owner = member.index(layout.member);
    row(memberParent[owner & 7]!, owner >>> 3);
    if ((owner & 7) !== 1) continue;
    const ref = typeRef(owner >>> 3);
    if (ref.ns !== 'BepInEx' || !['BepInPlugin', 'BepInDependency', 'BepInIncompatibility'].includes(ref.type)) continue;
    const source = assembly(ref.resolution);
    if (!source) continue;
    check(name(member) === '.ctor');
    const signature = binary(member.index(blob));
    const value = binary(valueIndex);
    const params = ref.type === 'BepInPlugin' ? 3 : ref.type === 'BepInDependency' ? 2 : 1;
    // HASTHIS, fixed parameter count, void return, string GUID.
    check(signature.byte() === 0x20 && signature.compressed() === params &&
      signature.byte() === 1 && signature.byte() === 0x0e && value.word() === 1);
    const id = pluginId(value);
    const group: Group = groups.get(typeId) ?? { assembly: source, requires: [], conflicts: [] };
    check(group.assembly === source);
    groups.set(typeId, group);
    check(groups.size <= 64);
    if (ref.type === 'BepInPlugin') {
      check(!group.plugin && signature.byte() === 0x0e && signature.byte() === 0x0e);
      directBase(typeId, source);
      readText(value, 1024); // display name is not an identifier
      group.plugin = { id, version: version(value) };
    } else if (ref.type === 'BepInIncompatibility') {
      check(group.conflicts.length < 64);
      group.conflicts.push(id);
    } else {
      check(group.requires.length < 64);
      const second = signature.byte();
      if (second === 0x0e) group.requires.push({ id, min: version(value) });
      else {
        check(second === 0x11); // VALUETYPE BepInDependency.DependencyFlags
        const enumType = signature.compressed();
        check((enumType & 3) === 1);
        const flags = typeRef(enumType >>> 2);
        check(flags.type === 'DependencyFlags' && !flags.ns && flags.resolution === (owner >>> 3) * 4 + 3);
        const bits = value.dword();
        check(bits === 1 || bits === 2);
        group.requires.push(bits === 1 ? { id } : { id, optional: true });
      }
    }
    check(!signature.left && value.word() === 0 && !value.left); // no named arguments
  }
  // A blob index must name the beginning of an item, not bytes inside a
  // different signature or payload. Limit the number of heap entries visited.
  const heap = new Reader(streams.blobs);
  heap.pos = 1;
  for (let i = 0; blobOffsets.size; i++) {
    check(i < 524288);
    blobOffsets.delete(heap.pos);
    const length = heap.compressed();
    check(length <= heap.left);
    heap.pos += length;
  }
  const plugins: BepPlugin[] = [];
  for (const { plugin, requires, conflicts } of groups.values()) {
    if (plugin) plugins.push({ ...plugin, requires, conflicts });
  }
  return plugins;
}

/** Empty means no supported plugin declaration. Unknown/unreadable is undefined. */
export function readBepInExMetadata(bytes: Uint8Array): BepPlugin[] | undefined {
  try {
    if (bytes.byteLength > 32 * 1024 * 1024) return;
    return declarations(readStreams(metadataRoot(bytes)));
  } catch { return undefined; }
}
