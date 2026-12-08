export const regions = [
  'Andaman and Nicobar Islands', 'Andhra Pradesh', 'Arunachal Pradesh', 'Assam', 'Bihar', 'Chandigarh',
  'Chhattisgarh', 'Dadra and Nagar Haveli and Daman and Diu', 'Delhi', 'Goa', 'Gujarat', 'Haryana',
  'Himachal Pradesh', 'Jammu and Kashmir', 'Jharkhand', 'Karnataka', 'Kerala', 'Ladakh', 'Lakshadweep',
  'Madhya Pradesh', 'Maharashtra', 'Manipur', 'Meghalaya', 'Mizoram', 'Nagaland', 'Odisha', 'Puducherry',
  'Punjab', 'Rajasthan', 'Sikkim', 'Tamil Nadu', 'Telangana', 'Tripura', 'Uttar Pradesh', 'Uttarakhand', 'West Bengal',
] as const
export const categories = [
  'Bags and luggage', 'Books and stationery', 'Clothing and accessories', 'Documents and IDs',
  'Electronics', 'Jewellery and watches', 'Keys', 'Wallets and purses', 'Other',
] as const

export type ReportKind = 'lost' | 'found'
export interface ReportFields {
  kind: ReportKind
  title: string
  category: string
  description: string
  occurrence_date: string
  approximate_time: string | null
  city: string
  state_or_union_territory: string
  approximate_location: string
  private_identifying_details: string | null
}

export class InvalidReport extends Error {}

export function parseReport(input: unknown): ReportFields {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new InvalidReport('Enter the report details.')
  const values = input as Record<string, unknown>

  function text(name: string, label: string, max: number, optional?: false): string
  function text(name: string, label: string, max: number, optional: true): string | null
  function text(name: string, label: string, max: number, optional = false) {
    const value = values[name]
    if (optional && (value === null || value === undefined || value === '')) return null
    if (typeof value !== 'string') throw new InvalidReport(`Enter ${label}.`)
    const trimmed = value.trim()
    if (!trimmed && optional) return null
    if (!trimmed) throw new InvalidReport(`Enter ${label}.`)
    if ([...trimmed].length > max || trimmed.includes('\0')) {
      throw new InvalidReport(`Enter valid text for ${label}, up to ${max} characters.`)
    }
    return trimmed
  }

  const kind = values.kind
  if (kind !== 'lost' && kind !== 'found') throw new InvalidReport('Choose a lost or found report.')
  const category = text('category', 'a category', 100)
  if (!categories.some(value => value === category)) throw new InvalidReport('Choose a listed category.')
  const region = text('state_or_union_territory', 'a state or union territory', 100)
  if (!regions.some(value => value === region)) throw new InvalidReport('Choose a listed state or union territory.')

  const date = text('occurrence_date', 'the date', 10)
  const parsed = new Date(date + 'T00:00:00Z')
  if (!/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(parsed.getTime()) ||
      parsed.toISOString().slice(0, 10) !== date) throw new InvalidReport('Enter a valid date.')
  const time = text('approximate_time', 'an approximate time', 8, true)
  if (time && !/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(time)) {
    throw new InvalidReport('Enter a valid approximate time.')
  }

  return {
    kind, category, state_or_union_territory: region, occurrence_date: date, approximate_time: time,
    title: text('title', 'an item title', 100),
    description: text('description', 'a description', 1500),
    city: text('city', 'a city or town', 100),
    approximate_location: text('approximate_location', 'an approximate location', 200),
    private_identifying_details: text('private_identifying_details', 'additional identifying information', 1000, true),
  }
}
