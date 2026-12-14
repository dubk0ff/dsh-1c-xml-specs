#!/usr/bin/env node
/**
 * Функциональные проверки провайдера навыка: пакет монтируется как модуль,
 * регистрируется на поддельном `ctx.skills`, и его `list()`/`get()` вызываются
 * так, как это сделает реестр DSH.
 *
 * Проверяется именно контракт провайдера, потому что ошибки здесь не видны
 * статически: реестр читает `skill.invocation.modelInvocable` без проверки и
 * падает на кандидате без политики, а `resourceBase` нужен, чтобы модель
 * знала, откуда читать справочники.
 *
 * Запуск: node scripts/test.mjs
 */

import { readFile, readdir, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const failures = []
const checks = []

function check(label, condition, detail) {
  checks.push({ label, ok: condition, detail })
  if (!condition) failures.push(`${label}${detail === undefined ? '' : `: ${detail}`}`)
}

// ---------------------------------------------------------------------------
// Монтирование плагина на поддельный контекст
// ---------------------------------------------------------------------------

let registered = undefined
const logged = []
const ctx = {
  logger: { warn: text => logged.push(text), info: () => {}, error: () => {} },
  skills: {
    registerProvider(factory) {
      // Реестр вызывает фабрику с объектом управления: сигнал отмены и
      // функцию сброса кэша каталога.
      const controller = new AbortController()
      const control = { signal: controller.signal, invalidate: () => { invalidated += 1 } }
      registered = factory(control)
      return () => controller.abort()
    },
  },
}
let invalidated = 0

const moduleUrl = pathToFileURL(join(root, 'lib', 'index.js')).href
const mod = await import(moduleUrl)

check('модуль экспортирует inject', Array.isArray(mod.inject) && mod.inject.includes('skills'), JSON.stringify(mod.inject))
check('модуль экспортирует apply', typeof mod.apply === 'function')

mod.apply(ctx, { skillName: 'dsh-1c-xml-specs' })
check('провайдер зарегистрирован', registered !== undefined)
check('провайдер назван по пакету', registered?.name === 'dsh-1c-xml-specs', registered?.name)

// ---------------------------------------------------------------------------
// list() — каталог
// ---------------------------------------------------------------------------

const candidates = await registered.list()
check('list() вернул ровно одного кандидата', candidates.length === 1, String(candidates.length))

const candidate = candidates[0] ?? {}
check('кандидат: name', candidate.name === 'dsh-1c-xml-specs', candidate.name)
check('кандидат: description заполнен', (candidate.description?.length ?? 0) > 80, `${candidate.description?.length ?? 0} символов`)
check('кандидат: whenToUse заполнен', (candidate.whenToUse?.length ?? 0) > 40, `${candidate.whenToUse?.length ?? 0} символов`)
check('кандидат: source = bundled', candidate.source === 'bundled', candidate.source)
check('кандидат: provider указан', candidate.provider === 'dsh-1c-xml-specs', candidate.provider)

// Политика вызова — то, на чём реестр падает, если её не отдать.
check('кандидат: invocation.modelInvocable', candidate.invocation?.modelInvocable === true)
check('кандидат: invocation.userInvocable', candidate.invocation?.userInvocable === true)
check('кандидат: invocation — не общий объект', candidate.invocation !== candidates[0]?.invocation || candidates.length === 1)

// resourceBase — ради него и сделан провайдер: без него модель не знает,
// откуда читать справочники.
check('кандидат: resourceBase — каталог', candidate.resourceBase?.kind === 'directory', candidate.resourceBase?.kind)
const resourcePath = candidate.resourceBase?.path
check('кандидат: resourceBase указывает на каталог навыка', typeof resourcePath === 'string' && resourcePath.endsWith('dsh-1c-xml-specs'), resourcePath)
if (typeof resourcePath === 'string') {
  const info = await stat(resourcePath).catch(() => undefined)
  check('каталог ресурсов существует', info?.isDirectory() === true, resourcePath)
  const refsDir = join(resourcePath, 'references')
  const refsInfo = await stat(refsDir).catch(() => undefined)
  check('каталог references существует', refsInfo?.isDirectory() === true, refsDir)
}

check('кандидат: locator.bodyPath', typeof candidate.locator?.bodyPath === 'string' && candidate.locator.bodyPath.endsWith('SKILL.md'), candidate.locator?.bodyPath)

// ---------------------------------------------------------------------------
// get() — тело навыка
// ---------------------------------------------------------------------------

const definition = await registered.get(candidate)
check('get() вернул определение', definition !== undefined)
check('определение: name совпадает с кандидатом', definition?.name === candidate.name)
check('определение: content непустой', (definition?.content?.length ?? 0) > 2000, `${definition?.content?.length ?? 0} символов`)
check('определение: path указан', typeof definition?.path === 'string', definition?.path)
check('определение: invocation присутствует', definition?.invocation?.modelInvocable === true)
check('определение: resourceBase присутствует', definition?.resourceBase?.kind === 'directory')

// Тело начинается с frontmatter, который разобрал провайдер.
check('тело начинается с frontmatter', definition?.content?.startsWith('---\n') === true, JSON.stringify(definition?.content?.slice(0, 12)))
check('тело содержит карту справочников', definition?.content?.includes('Карта справочников') === true)

// ---------------------------------------------------------------------------
// Справочники: читаемость, ссылки из SKILL.md, непустота
// ---------------------------------------------------------------------------

const skillDir = join(root, 'skill', 'dsh-1c-xml-specs')
const refsDir = join(skillDir, 'references')
const refFiles = (await readdir(refsDir)).filter(name => name.endsWith('.md')).sort()
check('справочников пятнадцать', refFiles.length === 15, String(refFiles.length))

let totalBytes = 0
for (const name of refFiles) {
  const path = join(refsDir, name)
  const info = await stat(path)
  totalBytes += info.size
  const text = await readFile(path, 'utf8')
  check(`references/${name}: непустой`, info.size > 1000, `${info.size} байт`)
  check(`references/${name}: упомянут в SKILL.md`, definition.content.includes(`references/${name}`))
  // Справочники большие: модель читает их выборочно, значит нужны заголовки.
  check(`references/${name}: есть заголовок H1`, /^#\s+\S/m.test(text))
  check(`references/${name}: есть разделы`, (text.match(/^##\s+\S/gm) ?? []).length >= 2, `${(text.match(/^##\s+\S/gm) ?? []).length} разделов`)
}
check('суммарный объём справочников > 400 КБ', totalBytes > 400 * 1024, `${Math.round(totalBytes / 1024)} КБ`)

// ---------------------------------------------------------------------------
// Поведение при отсутствии файла: get() должен сбросить каталог, а не упасть
// ---------------------------------------------------------------------------

const ghost = { locator: { bodyPath: join(skillDir, 'НЕТ-ТАКОГО-ФАЙЛА.md'), directory: skillDir } }
const missing = await registered.get(ghost)
check('get() по отсутствующему файлу возвращает undefined', missing === undefined)
check('get() по отсутствующему файлу сбрасывает каталог', invalidated > 0, String(invalidated))

// ---------------------------------------------------------------------------
// dispose() идемпотентен
// ---------------------------------------------------------------------------

registered.dispose()
registered.dispose()
const afterDispose = await registered.list()
check('после dispose() list() пуст', afterDispose.length === 0, String(afterDispose.length))

// ---------------------------------------------------------------------------
// Предупреждений в лог быть не должно: они означают нечитаемый навык
// ---------------------------------------------------------------------------

check('в лог не писались предупреждения', logged.length === 0, logged.join(' | '))

for (const { label, ok } of checks) {
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${label}`)
}
console.log(`\n${checks.length - failures.length}/${checks.length} проверок пройдено`)
if (failures.length > 0) {
  console.error(`\nПровалено:\n${failures.map(failure => `  - ${failure}`).join('\n')}`)
  process.exit(1)
}
