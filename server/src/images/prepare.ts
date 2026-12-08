import sharp from 'sharp'
import { REPORT_IMAGE_MAX_BYTES, type ReportImageMime } from '../../../shared/report-image.js'

const formats = { 'image/jpeg': 'jpeg', 'image/png': 'png', 'image/webp': 'webp' } as const

export class ImageUploadError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message)
  }
}

function looksLike(bytes: Buffer, mime: ReportImageMime) {
  switch (mime) {
    case 'image/jpeg': return bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))
    case 'image/png': return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    case 'image/webp': return bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
  }
}

export async function prepareImage(bytes: Buffer, mime: ReportImageMime) {
  if (!looksLike(bytes, mime)) throw new ImageUploadError(415, 'The file does not match the selected image type.')

  let cleaned: Buffer
  try {
    const image = sharp(bytes, { failOn: 'warning', limitInputPixels: 24_000_000 })
    const metadata = await image.metadata()
    if (metadata.format !== formats[mime]) throw new Error('Unexpected image format.')
    // Apply camera orientation before stripping EXIF and other source metadata.
    cleaned = await image.autoOrient()
      .resize({ width: 2400, height: 2400, fit: 'inside', withoutEnlargement: true })
      .toFormat(formats[mime]).toBuffer()
  } catch {
    throw new ImageUploadError(422, 'Could not read this image. Choose a valid, smaller photo and try again.')
  }

  if (cleaned.length > REPORT_IMAGE_MAX_BYTES) {
    throw new ImageUploadError(413, 'The processed image exceeds 5 MiB. Choose a smaller photo.')
  }
  return cleaned
}
