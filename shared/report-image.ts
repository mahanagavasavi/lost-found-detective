export const REPORT_IMAGE_BUCKET = 'item-images'
export const REPORT_IMAGE_MAX_BYTES = 5 * 1024 * 1024
export const REPORT_IMAGE_DIRECT_THRESHOLD_BYTES = 3_500_000
export const REPORT_IMAGE_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const
export type ReportImageMime = typeof REPORT_IMAGE_MIME_TYPES[number]

export function isReportImageMime(value: string | undefined): value is ReportImageMime {
  return REPORT_IMAGE_MIME_TYPES.some(type => type === value)
}
