import { NextRequest, NextResponse } from 'next/server'
import { createClient as createServerClient } from '@/lib/supabase/server'
import { createClient as createServiceClient } from '@supabase/supabase-js'
import { fetchCOT, fetchLicitaciones, type ItemSync } from '@/lib/mp-api'

export const maxDuration = 60

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SbClient = any

const REGIONES = ['16'] // Solo Región del Ñuble

export async function GET(req: NextRequest) {
  // ── Autenticación: CRON_SECRET o sesión admin ────────────────
  const authHeader = req.headers.get('authorization') ?? ''
  const cronSecret = process.env.CRON_SECRET ?? ''
  const esCron = cronSecret && authHeader === `Bearer ${cronSecret}`

  let orgId: string
  let supabase: SbClient
  let creadoPor: string

  if (esCron) {
    supabase = createServiceClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    )
    const rut = process.env.MP_RUT_PROVEEDOR ?? ''
    if (!rut) return NextResponse.json({ error: 'MP_RUT_PROVEEDOR no configurado' }, { status: 500 })
    const { data: orgRow } = await supabase.from('organizaciones').select('id').eq('rut', rut).maybeSingle()
    if (!orgRow) return NextResponse.json({ error: `Org con rut ${rut} no encontrada` }, { status: 404 })
    orgId = orgRow.id
    // Usar usuario admin para creado_por
    const { data: adminRow } = await supabase
      .from('usuarios').select('id').eq('org_id', orgId).eq('rol', 'admin').maybeSingle()
    if (!adminRow) return NextResponse.json({ error: 'No se encontró usuario admin' }, { status: 500 })
    creadoPor = adminRow.id
  } else {
    const serverClient = await createServerClient()
    const { data: { user } } = await serverClient.auth.getUser()
    if (!user) return NextResponse.json({ error: 'No autenticado' }, { status: 401 })
    const { data: perfil } = await serverClient
      .from('usuarios').select('org_id, rol').eq('id', user.id).single()
    if (!perfil || perfil.rol !== 'admin') {
      return NextResponse.json({ error: 'Solo administradores' }, { status: 403 })
    }
    orgId = perfil.org_id
    creadoPor = user.id
    supabase = createServiceClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    )
  }

  const MP_API_KEY = process.env.MP_BUSCADOR_API_KEY ?? ''
  const MP_TICKET  = process.env.MP_TICKET ?? ''

  // ── Buscar licitaciones nuevas de las últimas 2 horas ────────
  const ahora = new Date()
  const hace48h = new Date(ahora.getTime() - 48 * 60 * 60 * 1000)
  const fmt = (d: Date) => d.toISOString().slice(0, 10)

  const [cotItems, licItems] = await Promise.all([
    MP_API_KEY
      ? fetchCOT(fmt(hace48h), fmt(ahora), REGIONES, MP_API_KEY).catch(() => [] as ItemSync[])
      : Promise.resolve([] as ItemSync[]),
    MP_TICKET
      ? fetchLicitaciones(MP_TICKET, REGIONES).catch(() => [] as ItemSync[])
      : Promise.resolve([] as ItemSync[]),
  ])

  const relevantes = [...cotItems, ...licItems]
  console.log(`[auto-sync] Candidatos región 16: ${relevantes.length}`)

  if (relevantes.length === 0) {
    return NextResponse.json({ importadas: 0, candidatos: 0 })
  }

  // ── Excluir ya importadas ─────────────────────────────────────
  const codigos = relevantes.map(r => r.codigo)
  const { data: existentes } = await supabase
    .from('licitaciones')
    .select('codigo_chilecompra')
    .eq('org_id', orgId)
    .in('codigo_chilecompra', codigos)
  const yaExisten = new Set((existentes ?? []).map((r: { codigo_chilecompra: string }) => r.codigo_chilecompra))

  const nuevas = relevantes.filter(r => !yaExisten.has(r.codigo) && r.fecha_cierre !== null)
  console.log(`[auto-sync] Nuevas a importar: ${nuevas.length}`)

  if (nuevas.length === 0) {
    return NextResponse.json({ importadas: 0, candidatos: relevantes.length })
  }

  // ── Importar ──────────────────────────────────────────────────
  const rows = nuevas.map(item => ({
    org_id:            orgId,
    codigo_chilecompra: item.codigo,
    nombre:            item.nombre,
    descripcion:       item.descripcion ?? null,
    estado:            'sin_definir',
    resultado:         null,
    fecha_publicacion: item.fecha_publicacion,
    fecha_cierre_1:    item.fecha_cierre,
    fecha_cierre_2:    null,
    institucion:       item.organismo,
    institucion_id:    null,
    monto_clp:         item.monto,
    creado_por:        creadoPor,
  }))

  const { data: inserted, error } = await supabase
    .from('licitaciones')
    .insert(rows)
    .select('id, codigo_chilecompra')

  if (error) {
    console.error('[auto-sync] Error al insertar:', error.message)
    return NextResponse.json({ error: error.message }, { status: 500 })
  }

  console.log(`[auto-sync] Importadas: ${inserted?.length ?? 0}`)
  return NextResponse.json({
    importadas: inserted?.length ?? 0,
    candidatos: relevantes.length,
    codigos: (inserted ?? []).map((r: { codigo_chilecompra: string }) => r.codigo_chilecompra),
  })
}
