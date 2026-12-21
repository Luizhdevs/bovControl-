import { prisma } from '@/lib/prisma'
import { Prisma } from '@prisma/client'
import { unstable_cache } from 'next/cache'
import { subDays } from 'date-fns'
import type { AnimalFiltersInput } from './schema'
import type {
  AnimalListItem,
  AnimalPage,
  AnimalWithRelations,
  AnimalSelectOption,
  AnimalStats,
  LotSelectOption,
} from './types'

// ─── Builder de where clause ──────────────────────────────

function splitFilter(val: string | undefined): string[] {
  return val?.split(',').map(s => s.trim()).filter(Boolean) ?? []
}

function agePresetToRange(preset: string): { gte?: Date; lte?: Date } | null {
  const today = new Date()
  const map: Record<string, { gte?: Date; lte?: Date }> = {
    '0-30':    { gte: subDays(today, 30) },
    '30-90':   { gte: subDays(today, 90),  lte: subDays(today, 30) },
    '90-180':  { gte: subDays(today, 180), lte: subDays(today, 90) },
    '180-365': { gte: subDays(today, 365), lte: subDays(today, 180) },
    '365-730': { gte: subDays(today, 730), lte: subDays(today, 365) },
    '730+':    { lte: subDays(today, 730) },
  }
  return map[preset] ?? null
}

function buildAnimalWhere(
  farmId:  string,
  filters: Partial<AnimalFiltersInput>,
): Prisma.AnimalWhereInput {
  const {
    search,
    sex,
    category,
    status    = 'ACTIVE',
    purpose,
    lotId,
    pastureId,
    agePreset,
  } = filters

  // Parseia listas separadas por vírgula
  const categories  = splitFilter(category)
  const sexes       = splitFilter(sex)
  const statuses    = splitFilter(status).filter(s => s !== 'ALL')
  const agePresets  = splitFilter(agePreset)
  const lotIds      = splitFilter(lotId)
  const pastureIds  = splitFilter(pastureId)
  const purposes    = splitFilter(purpose)

  // Filtro de status — vazio = sem filtro (ALL)
  const statusFilter = statuses.length === 0  ? {}
    : statuses.length === 1                   ? { status: statuses[0] }
    : { status: { in: statuses } }

  // Filtro de categoria
  const categoryFilter = categories.length === 0 ? {}
    : categories.length === 1                    ? { category: categories[0] }
    : { category: { in: categories } }

  // Filtro de sexo
  const sexFilter = sexes.length === 0 ? {}
    : sexes.length === 1              ? { sex: sexes[0] }
    : { sex: { in: sexes } }

  // Filtro de finalidade
  const purposeFilter = purposes.length === 0 ? {}
    : purposes.length === 1                   ? { purpose: purposes[0] }
    : { purpose: { in: purposes } }

  // Filtro de lote/pasto (pasto tem precedência)
  let lotFilter: object = {}
  if (pastureIds.length > 0) {
    const hasNone = pastureIds.includes('none')
    const realIds = pastureIds.filter(id => id !== 'none')
    if (hasNone && realIds.length > 0) {
      lotFilter = { OR: [{ lot: { is: null } }, { lot: { pastureId: { in: realIds } } }] }
    } else if (hasNone) {
      lotFilter = { lot: { is: null } }
    } else {
      lotFilter = realIds.length === 1
        ? { lot: { pastureId: realIds[0] } }
        : { lot: { pastureId: { in: realIds } } }
    }
  } else if (lotIds.length > 0) {
    const hasNone = lotIds.includes('none')
    const realIds = lotIds.filter(id => id !== 'none')
    if (hasNone && realIds.length > 0) {
      lotFilter = { OR: [{ lotId: null }, { lotId: { in: realIds } }] }
    } else if (hasNone) {
      lotFilter = { lotId: null }
    } else {
      lotFilter = realIds.length === 1
        ? { lotId: realIds[0] }
        : { lotId: { in: realIds } }
    }
  }

  // Condições AND opcionais (search e age preset usam OR interno)
  const andConditions: object[] = []

  if (agePresets.length === 1) {
    const range = agePresetToRange(agePresets[0]!)
    if (range) andConditions.push({ birthDate: range })
  } else if (agePresets.length > 1) {
    const ranges = agePresets.map(p => agePresetToRange(p!)).filter(Boolean)
    if (ranges.length > 0) andConditions.push({ OR: ranges.map(r => ({ birthDate: r })) })
  }

  if (search) {
    const terms = search.split(',').map(t => t.trim()).filter(Boolean)
    if (terms.length > 0) {
      andConditions.push({
        OR: terms.flatMap((t): Prisma.AnimalWhereInput[] => {
          // Termo puramente numérico → match exato por brinco (ex: "26" → "BOV-0026")
          if (/^\d+$/.test(t)) {
            return [{ tag: { equals: `BOV-${t.padStart(4, '0')}`, mode: 'insensitive' } }]
          }
          // Texto → busca parcial em brinco e nome
          return [
            { tag:  { contains: t, mode: 'insensitive' } },
            { name: { contains: t, mode: 'insensitive' } },
          ]
        }),
      })
    }
  }

  return {
    farmId,
    ...statusFilter,
    ...categoryFilter,
    ...sexFilter,
    ...purposeFilter,
    ...lotFilter,
    ...(andConditions.length > 0 && { AND: andConditions }),
  } as Prisma.AnimalWhereInput
}

const ANIMAL_LIST_SELECT = {
  id:                     true,
  tag:                    true,
  name:                   true,
  sex:                    true,
  category:               true,
  status:                 true,
  purpose:                true,
  breed:                  true,
  birthDate:              true,
  lastVeterinaryReportAt: true,
  lot: {
    select: {
      id:       true,
      name:     true,
      type:     true,
      pasture:  { select: { id: true, name: true } },
    },
  },
  mother: {
    select: { id: true, tag: true, name: true },
  },
  photos: {
    where:  { isPrimary: true },
    select: { url: true, thumbnailUrl: true },
    take:   1,
  },
  _count: {
    select: { photos: true },
  },
} satisfies Prisma.AnimalSelect

// ─── Listagem paginada ────────────────────────────────────

/**
 * Retorna página de animais + total em 2 queries paralelas.
 * Padrão: 50 animais por página, page = 1.
 */
export async function getAnimalsByFarm(
  farmId:   string,
  filters:  Partial<AnimalFiltersInput> = {},
  page      = 1,
  pageSize  = 50,
): Promise<AnimalPage> {
  const where = buildAnimalWhere(farmId, filters)
  const skip  = (page - 1) * pageSize

  const { sortBy = 'tag_asc' } = filters
  const orderBy =
    sortBy === 'tag_desc'  ? [{ tag:       'desc' as const }] :
    sortBy === 'name_asc'  ? [{ name:      'asc'  as const }, { tag: 'asc' as const }] :
    sortBy === 'name_desc' ? [{ name:      'desc' as const }, { tag: 'asc' as const }] :
    sortBy === 'age_asc'   ? [{ birthDate: 'asc'  as const }, { tag: 'asc' as const }] :
    sortBy === 'age_desc'  ? [{ birthDate: 'desc' as const }, { tag: 'asc' as const }] :
    /* tag_asc / tag */      [{ tag: 'asc' as const }]

  const [animals, total] = await Promise.all([
    prisma.animal.findMany({
      where,
      select:  ANIMAL_LIST_SELECT,
      orderBy,
      skip,
      take:    pageSize,
    }),
    prisma.animal.count({ where }),
  ])

  return {
    items:     animals.map((a) => ({ ...a, primaryPhoto: a.photos[0] ?? null })),
    total,
    page,
    pageCount: Math.max(1, Math.ceil(total / pageSize)),
  }
}

// ─── Detalhes ──────────────────────────────────────────────

export async function getAnimalById(
  id:     string,
  farmId: string,
): Promise<AnimalWithRelations | null> {
  return prisma.animal.findFirst({
    where: { id, farmId },
    include: {
      lot:    true,
      mother: { select: { id: true, tag: true, name: true } },
      father: { select: { id: true, tag: true, name: true } },
      maternalChildren: {
        select:  { id: true, tag: true, name: true, sex: true, category: true, birthDate: true, status: true },
        orderBy: { birthDate: 'desc' },
      },
      photos: { orderBy: { takenAt: 'desc' } },
      weightRecords: {
        orderBy: { measuredAt: 'desc' },
        take:    10,
      },
      reproductions: {
        orderBy: { date: 'desc' },
        take:    5,
      },
      _count: {
        select: { milkRecords: true, healthEvents: true, photos: true },
      },
    },
  })
}

// ─── Seleção de pais (combobox) ────────────────────────────

export async function getAnimalsForParentSelect(
  farmId: string,
  sex:    'MALE' | 'FEMALE',
  search?: string,
): Promise<AnimalSelectOption[]> {
  return prisma.animal.findMany({
    where: {
      farmId,
      sex,
      status: 'ACTIVE',
      ...(search && {
        OR: [
          { tag:  { contains: search, mode: 'insensitive' } },
          { name: { contains: search, mode: 'insensitive' } },
        ],
      }),
    },
    select: { id: true, tag: true, name: true, sex: true, category: true },
    orderBy: { tag: 'asc' },
    take: 500,
  })
}

// ─── Seleção de lotes (form de animal) ────────────────────

export async function getLotsForSelect(farmId: string): Promise<LotSelectOption[]> {
  return prisma.lot.findMany({
    where:   { farmId, isActive: true },
    select: {
      id:          true,
      name:        true,
      type:        true,
      maxCapacity: true,
      _count:      { select: { animals: { where: { status: 'ACTIVE' } } } },
    },
    orderBy: { name: 'asc' },
  })
}

// ─── Estatísticas ──────────────────────────────────────────

async function _getAnimalStats(farmId: string): Promise<AnimalStats> {
  const [byCategory, bySex] = await Promise.all([
    prisma.animal.groupBy({
      by:    ['category'],
      where: { farmId, status: 'ACTIVE' },
      _count: { id: true },
    }),
    prisma.animal.groupBy({
      by:    ['sex'],
      where: { farmId, status: 'ACTIVE' },
      _count: { id: true },
    }),
  ])

  const countOf    = (cat: string) => byCategory.find((b) => b.category === cat)?._count.id ?? 0
  const countBySex = (sex: string) => bySex.find((b) => b.sex === sex)?._count.id ?? 0
  const total      = byCategory.reduce((sum, b) => sum + b._count.id, 0)

  return {
    total,
    cows:    countOf('COW'),
    heifers: countOf('HEIFER'),
    calves:  countOf('CALF'),
    bulls:   countOf('BULL'),
    steers:  countOf('STEER'),
    females: countBySex('FEMALE'),
    males:   countBySex('MALE'),
  }
}

export const getAnimalStats = unstable_cache(
  _getAnimalStats,
  ['animal-stats'],
  { revalidate: 30, tags: ['animal-stats'] },
)

// ─── Animais recém adicionados ────────────────────────────

export async function getRecentAnimalsCount(
  farmId: string,
  days    = 7,
): Promise<number> {
  return prisma.animal.count({
    where: {
      farmId,
      status:    'ACTIVE',
      createdAt: { gte: subDays(new Date(), days) },
    },
  })
}

// ─── Geração de tag ───────────────────────────────────────

/**
 * Gera o próximo tag disponível para a fazenda (formato BOV-XXXX).
 *
 * Busca apenas o tag mais alto (1 linha) em vez de carregar todos.
 * Tags seguem BOV-NNNN (padding fixo de 4 dígitos), portanto
 * ordenação lexicográfica = ordenação numérica para até 9999 animais.
 *
 * Nota: sujeito a race condition em cadastros simultâneos de alta
 * frequência. Para produção com muitos usuários, usar sequência
 * PostgreSQL por fazenda (nextval).
 */
export async function generateAnimalTag(farmId: string): Promise<string> {
  const latest = await prisma.animal.findFirst({
    where:   { farmId },
    select:  { tag: true },
    orderBy: { tag: 'desc' },
  })

  const maxNum = latest
    ? (parseInt(latest.tag.match(/(\d+)$/)?.[1] ?? '0', 10) || 0)
    : 0

  return `BOV-${String(maxNum + 1).padStart(4, '0')}`
}

// ─── Pastos para select ───────────────────────────────────

export async function getPasturesForSelect(farmId: string) {
  return prisma.pasture.findMany({
    where:   { farmId },
    select:  { id: true, name: true },
    orderBy: { name: 'asc' },
  })
}
