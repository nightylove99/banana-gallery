import sharp from 'sharp'
import type { GalleryImage } from '../../src/types'
import { readSharpInput } from '../storage/sharp-input'
import { workCode } from './work-code'

export function resolveWorkDate(createdAt: string, timeZone?: string): string {
  const zone = (timeZone ?? process.env.BANANA_GALLERY_TIMEZONE)?.trim()
  const options: Intl.DateTimeFormatOptions = { year: 'numeric', month: '2-digit', day: '2-digit' }
  let formatter: Intl.DateTimeFormat | undefined
  // Intl also accepts numeric offsets on newer runtimes; only named IANA zones are supported here.
  if (zone && !/^[+-]/.test(zone)) {
    try { formatter = new Intl.DateTimeFormat('en-CA', { ...options, timeZone: zone }) }
    catch (error) { if (!(error instanceof RangeError)) throw error }
  }
  formatter ??= new Intl.DateTimeFormat('en-CA', options)
  const parts = formatter.formatToParts(new Date(createdAt))
  const datePart = (type: 'year' | 'month' | 'day') => parts.find(part => part.type === type)!.value
  return `${datePart('year').padStart(4, '0')}-${datePart('month')}-${datePart('day')}`
}

export function formatWorkJpegFilename(image: Pick<GalleryImage, 'id' | 'createdAt'>, timeZone?: string): string {
  return `${resolveWorkDate(image.createdAt, timeZone)}_${workCode(image.id)}.jpg`
}

// Sharp's withExif() also emits default orientation and other tags. Build a
// single-entry EXIF segment so ImageDescription is the only EXIF field.
function addWorkDescription(jpeg: Buffer, code: string): Buffer {
  const description = Buffer.from(`Banana Gallery #${code.replace(/^#/, '')}\0`, 'ascii')
  const ifdOffset = 8
  const entryOffset = ifdOffset + 2
  const descriptionOffset = entryOffset + 12 + 4 // One IFD entry, then a zero next-IFD pointer.
  const tiff = Buffer.alloc(descriptionOffset)
  tiff.write('II', 0, 'ascii') // Little endian.
  tiff.writeUInt16LE(42, 2)
  tiff.writeUInt32LE(ifdOffset, 4)
  tiff.writeUInt16LE(1, ifdOffset)
  tiff.writeUInt16LE(0x010e, entryOffset) // ImageDescription.
  tiff.writeUInt16LE(2, entryOffset + 2) // ASCII.
  tiff.writeUInt32LE(description.length, entryOffset + 4)
  tiff.writeUInt32LE(descriptionOffset, entryOffset + 8)

  const exif = Buffer.from('Exif\0\0', 'ascii')
  const app1 = Buffer.alloc(4)
  app1.writeUInt16BE(0xffe1, 0)
  app1.writeUInt16BE(2 + exif.length + tiff.length + description.length, 2)
  return Buffer.concat([jpeg.subarray(0, 2), app1, exif, tiff, description, jpeg.subarray(2)])
}

export async function encodeWorkJpeg(
  sourcePath: string,
  { workCode, quality = 90 }: { workCode: string; quality?: number },
): Promise<Buffer> {
  const jpeg = await sharp(await readSharpInput(sourcePath), { pages: 1 })
    .rotate()
    .flatten({ background: '#ffffff' })
    .toColourspace('srgb')
    .jpeg({ quality, chromaSubsampling: '4:4:4' })
    .toBuffer()
  return addWorkDescription(jpeg, workCode)
}
