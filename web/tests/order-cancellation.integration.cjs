/* eslint-disable @typescript-eslint/no-require-imports */
// Opt-in integration test. Set LABGEST_CANCEL_TEST_URL to a disposable local
// PostgreSQL database named labgest_cancel_test with the Prisma schema loaded.
const test = require('node:test'), assert = require('node:assert/strict')
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), ts = require('typescript')
const root = path.resolve(__dirname, '../..')
function loader(overrides = {}) {
  const cache = new Map()
  function load(name, from = root + '/web/src/index.ts') {
    if (name in overrides) return overrides[name]
    let file
    if (name === '@labgest/shared') file = root + '/packages/shared/src/index.ts'
    else if (name.startsWith('@/')) file = root + '/web/src/' + name.slice(2)
    else if (name.startsWith('.')) file = path.resolve(path.dirname(from), name)
    else return require(require.resolve(name, { paths: [root + '/web', root] }))
    if (!fs.existsSync(file)) file = ['.ts', '.tsx'].map(ext => file + ext).find(fs.existsSync)
    assert.ok(file, name)
    if (cache.has(file)) return cache.get(file)
    const exports = {}; cache.set(file, exports)
    vm.runInNewContext(ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
    } }).outputText, { exports, require: dep => load(dep, file), Date, Intl, Set, console, process: { env: {} } }, { filename: file })
    return exports
  }
  return load
}

const url = process.env.LABGEST_CANCEL_TEST_URL
test('cancels only the paused order when PostgreSQL stores microseconds', { skip: !url }, async () => {
  const dbUrl = new URL(url)
  assert.ok(['127.0.0.1', 'localhost'].includes(dbUrl.hostname))
  assert.equal(dbUrl.pathname, '/labgest_cancel_test')
  const { PrismaClient } = require('@prisma/client')
  const prisma = new PrismaClient({ datasourceUrl: url })
  const reason = 'Somente a impressão foi feita pelo laboratório.'
  const actor = { email: 'test@example.invalid' }
  const extra = { clienteNome: 'Cliente fictício', nomePaciente: 'Paciente fictício', dataEntrega: new Date('2027-01-10T00:00:00Z'), valor: 60, valorFinal: 60 }
  const revalidated = []
  const actions = loader({
    '@labgest/database': { prisma },
    '@/lib/auth-utils': { requireUser: async () => actor },
    'next/cache': { revalidatePath: path => { revalidated.push(path) } },
  })('@/actions/ordens')
  const ids = []
  try {
    const fabrication = await prisma.ordem.create({ data: { ...extra, servicoNome: 'Provisória + Guia', status: 'Pausado', etapaAtual: 'design', historicoEtapas: [{ acao: 'pausou' }] } })
    ids.push(fabrication.id)
    const print = await prisma.ordem.create({ data: { ...extra, servicoNome: 'Impressão', status: 'Entregue' } })
    ids.push(print.id)
    await prisma.$executeRaw`UPDATE public.ordens SET updated_at = TIMESTAMP '2026-12-15 18:00:00.123456' WHERE id = ${fabrication.id}`
    assert.equal((await actions.cancelarOrdem(fabrication.id, reason)).success, true)
    const after = await prisma.ordem.findUniqueOrThrow({ where: { id: fabrication.id } })
    assert.equal(after.status, 'Cancelado')
    assert.equal(after.motivoCancelamento, reason)
    assert.equal(after.canceladoPor, actor.email)
    assert.equal(after.historicoEtapas.length, 2)
    assert.equal(after.historicoEtapas[0].acao, 'pausou')
    const event = after.historicoEtapas[1]
    assert.equal(event.acao, 'cancelou')
    assert.equal(event.motivo, reason)
    assert.equal(event.por, actor.email)
    assert.equal(event.data, after.canceladoEm.toISOString())
    assert.deepEqual(await prisma.ordem.findUniqueOrThrow({ where: { id: print.id } }), print)
    assert.equal((await actions.cancelarOrdem(fabrication.id, reason)).success, false)
    assert.equal((await actions.cancelarOrdem(print.id, reason)).success, false)
    assert.deepEqual(revalidated, ['/ordens', '/producao', '/prioridades'])
  } finally {
    try {
      await prisma.ordem.deleteMany({ where: { id: { in: ids } } })
    } finally {
      await prisma.$disconnect()
    }
  }
})
