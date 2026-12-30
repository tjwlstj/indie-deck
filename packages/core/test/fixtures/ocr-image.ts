/** Synthetic PE header and padding only. Contains no executable code. */
export function ocrImage(arch: 'x86' | 'x64' | 'arm64' = 'x64'): Buffer {
  const bytes = Buffer.alloc(1024);
  bytes.writeUInt16LE(0x5a4d);
  bytes.writeUInt32LE(0x80, 0x3c);
  bytes.writeUInt32LE(0x4550, 0x80);
  bytes.writeUInt16LE({ x86: 0x14c, x64: 0x8664, arm64: 0xaa64 }[arch], 0x84);
  bytes.writeUInt16LE(1, 0x86);
  bytes.writeUInt16LE(arch === 'x86' ? 0xe0 : 0xf0, 0x94);
  bytes.writeUInt16LE(0x22, 0x96);
  bytes.writeUInt16LE(arch === 'x86' ? 0x10b : 0x20b, 0x98);
  return bytes;
}
