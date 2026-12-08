import type { ReportKind } from '../../shared/report'
import type { createFirebaseSupabaseClient } from '../supabase/client'

export type ReportListClient = ReturnType<typeof createFirebaseSupabaseClient>
export interface ReportSummary {
  id: string
  kind: ReportKind
  status: 'draft' | 'submitted' | 'withdrawn'
  title: string | null
  category: string | null
  city: string | null
  state_or_union_territory: string | null
  occurrence_date: string | null
}

export async function loadReports(client: ReportListClient, page: number, pageSize: number, signal?: AbortSignal) {
  const start = page * pageSize
  const query = client.from('reports')
    .select('id,kind,status,title,category,city,state_or_union_territory,occurrence_date')
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .range(start, start + pageSize)
  if (signal) query.abortSignal(signal)

  const { data, error } = await query.overrideTypes<ReportSummary[], { merge: false }>()
  if (error || !data) throw new Error('Could not load your reports. Try again.')
  return { reports: data.slice(0, pageSize), hasNext: data.length > pageSize }
}
