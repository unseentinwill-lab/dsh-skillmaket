// 纯 JS 的 zip 打包(deflate),给「发布技能」用:技能包只有几十 KB 到几 MB,不值得再引一个压缩依赖。
// 条目名用 `/` 分隔的相对路径(与 skillpie CLI 一致,zip 根级直接是 SKILL.md)。
import { deflateRawSync } from 'node:zlib'

const CRC_TABLE = new Int32Array(256)
for (let n = 0; n < 256; n += 1) {
  let value = n
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
  CRC_TABLE[n] = value
}

export function crc32(buffer) {
  let value = -1
  for (let index = 0; index < buffer.length; index += 1) value = CRC_TABLE[(value ^ buffer[index]) & 0xff] ^ (value >>> 8)
  return (value ^ -1) >>> 0
}

function dosDateTime(date) {
  const source = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date()
  const year = Math.max(1980, source.getFullYear())
  const time = (source.getHours() << 11) | (source.getMinutes() << 5) | (source.getSeconds() >> 1)
  const day = ((year - 1980) << 9) | ((source.getMonth() + 1) << 5) | source.getDate()
  return { time, day }
}

/**
 * 打包一组内存文件为 zip。
 * @param {{ name: string, data: Buffer, mtime?: Date }[]} entries
 * @returns {Buffer}
 */
export function buildZip(entries) {
  const local = []
  const central = []
  let offset = 0
  entries.forEach((entry) => {
    const name = Buffer.from(String(entry.name), 'utf8')
    const data = entry.data
    const compressed = data.length ? deflateRawSync(data, { level: 9 }) : data
    const useDeflate = compressed.length < data.length
    const method = useDeflate ? 8 : 0
    const stored = useDeflate ? compressed : data
    const crc = crc32(data)
    const { time, day } = dosDateTime(entry.mtime)

    const header = Buffer.alloc(30)
    header.writeUInt32LE(0x04034b50, 0)
    header.writeUInt16LE(20, 4) // version needed
    header.writeUInt16LE(0x0800, 6) // UTF-8 文件名
    header.writeUInt16LE(method, 8)
    header.writeUInt16LE(time, 10)
    header.writeUInt16LE(day, 12)
    header.writeUInt32LE(crc, 14)
    header.writeUInt32LE(stored.length, 18)
    header.writeUInt32LE(data.length, 22)
    header.writeUInt16LE(name.length, 26)
    header.writeUInt16LE(0, 28)
    local.push(header, name, stored)

    const record = Buffer.alloc(46)
    record.writeUInt32LE(0x02014b50, 0)
    record.writeUInt16LE(20, 4) // version made by
    record.writeUInt16LE(20, 6) // version needed
    record.writeUInt16LE(0x0800, 8)
    record.writeUInt16LE(method, 10)
    record.writeUInt16LE(time, 12)
    record.writeUInt16LE(day, 14)
    record.writeUInt32LE(crc, 16)
    record.writeUInt32LE(stored.length, 20)
    record.writeUInt32LE(data.length, 24)
    record.writeUInt16LE(name.length, 28)
    record.writeUInt16LE(0, 30) // extra
    record.writeUInt16LE(0, 32) // comment
    record.writeUInt16LE(0, 34) // disk
    record.writeUInt16LE(0, 36) // internal attrs
    record.writeUInt32LE(0, 38) // external attrs
    record.writeUInt32LE(offset, 42)
    central.push(record, name)

    offset += header.length + name.length + stored.length
  })

  const directory = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20)
  return Buffer.concat([...local, directory, end])
}
