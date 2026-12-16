#!/usr/bin/env node
/**
 * Статические проверки пакета: манифест, патч, локали, иконка, frontmatter
 * навыка и наличие всех пятнадцати справочников. Ничего не монтирует.
 *
 * Запуск: node scripts/check.mjs
 */

import { readFile, readdir, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const failures = []
const checks = []

function check(label, condition, detail) {
  checks.push({ label, ok: condition, detail })
  if (!condition) failures.push(`${label}${detail === undefined ? '' : `: ${detail}`}`)
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'))
}

const manifest = await readJson(join(root, 'package.json'))

check('имя пакета', manifest.name === 'dsh-1c-xml-specs', manifest.name)
check('объявлен dsh.bundle.patch', manifest.dsh?.bundle?.patch === './cordis.patch.yml')
check('экспорт ./icon', manifest.exports?.['./icon'] === './icon.svg')
check('экспорт локалей', manifest.exports?.['./locale/*.json'] === './locale/*.json')
check('экспорт .', manifest.exports?.['.']?.default === './lib/index.js')
check('files содержит skill', manifest.files?.includes('skill'))
check('files содержит docs', manifest.files?.includes('docs'))
check('files содержит иконку', manifest.files?.includes('icon.svg'))
check('files содержит lib/index.js', manifest.files?.includes('lib/index.js'))
check('files содержит патч', manifest.files?.includes('cordis.patch.yml'))
check('files содержит .gitattributes', manifest.files?.includes('.gitattributes'))

// Окончания строк зафиксированы как LF. Без этого клон на Windows с
// core.autocrlf=true получает CRLF, а от них зависит разбор YAML, JSON и
// frontmatter навыка в lib/index.js.
const attributes = await readFile(join(root, '.gitattributes'), 'utf8')
check('.gitattributes требует LF', /^\*\s+text=auto\s+eol=lf\s*$/m.test(attributes))
check('.gitattributes покрывает markdown', /^\*\.md\s+text\s+eol=lf\s*$/m.test(attributes))
check('.gitattributes покрывает json', /^\*\.json\s+text\s+eol=lf\s*$/m.test(attributes))
check('.gitattributes покрывает yaml', /^\*\.ya?ml\s+text\s+eol=lf\s*$/m.test(attributes))

// Патч: должен быть insert с id и name, совпадающим с именем пакета.
const patch = await readFile(join(root, 'cordis.patch.yml'), 'utf8')
check('патч содержит insert', /^-\s*insert:/m.test(patch))
const patchName = /^\s*name:\s*(\S+)\s*$/m.exec(patch)?.[1]
check('патч называет пакет', patchName === manifest.name, patchName)
const patchId = /^\s*-\s*id:\s*(\S+)\s*$/m.exec(patch)?.[1]
check('id строки совпадает с именем пакета', patchId === manifest.name, patchId)
const patchSkillName = /^\s*skillName:\s*(\S+)\s*$/m.exec(patch)?.[1]
check('патч задаёт skillName', patchSkillName === manifest.name, patchSkillName)

// Локали: заголовок, описание и (когда объявлен) существующий документ сведений.
for (const language of ['en', 'ru']) {
  const localePath = join(root, 'locale', `${language}.json`)
  const locale = await readJson(localePath)
  check(`${language}: meta.title`, typeof locale.meta?.title === 'string' && locale.meta.title !== '')
  check(`${language}: meta.description`, typeof locale.meta?.description === 'string' && locale.meta.description.length > 80)
  const detail = locale.meta?.detail
  if (detail === undefined) continue
  check(`${language}: detail — .md`, detail.endsWith('.md'))
  const detailPath = join(root, detail)
  let exists = true
  try { await stat(detailPath) } catch { exists = false }
  check(`${language}: detail существует`, exists, detail)
  if (!exists) continue
  const document = await readFile(detailPath, 'utf8')
  const image = /^!\[[^\]]+\]\(([^)]+)\)\s*$/m.exec(document.trim())?.[1]
  check(`${language}: документ — ровно одна картинка`, image !== undefined)
  if (image === undefined) continue
  const imagePath = resolve(dirname(detailPath), image)
  let imageOk = true
  try {
    const info = await stat(imagePath)
    imageOk = info.isFile() && info.size < 5 * 1024 * 1024
  } catch { imageOk = false }
  check(`${language}: картинка существует и < 5 МиБ`, imageOk, image)
}

// Иконка: SVG, ограничение размера, отсутствие запрещённых конструкций.
const iconPath = join(root, 'icon.svg')
const iconInfo = await stat(iconPath)
const icon = await readFile(iconPath, 'utf8')
check('иконка < 256 КиБ', iconInfo.size < 256 * 1024, `${iconInfo.size} байт`)
check('иконка — SVG', icon.trimStart().startsWith('<svg'))
check('иконка 36x36', /width="36"\s+height="36"/.test(icon))
for (const forbidden of ['<script', '<style', 'foreignObject', 'onload=', '<image', '<text']) {
  check(`иконка без ${forbidden}`, !icon.includes(forbidden))
}
// Плитку рисует Plugin Manager, поэтому иконка не должна заливать весь холст.
// Единственный rect 36x36 в этом файле — маска для прозрачного выреза.
const fullBleedFill = /<rect[^>]*width="36"[^>]*height="36"[^>]*fill="(?!none|#fff|url\()/.test(icon)
check('иконка не заливает весь холст', !fullBleedFill)

// Навык: каталог, имя из frontmatter, обязательные поля, справочники.
const skillRoot = join(root, 'skill')
const skillDirs = (await readdir(skillRoot, { withFileTypes: true })).filter(entry => entry.isDirectory())
check('ровно один каталог навыка', skillDirs.length === 1, String(skillDirs.length))

const skillDir = join(skillRoot, skillDirs[0]?.name ?? '')
const skillFile = join(skillDir, 'SKILL.md')
const skillBytes = await readFile(skillFile)
// BOM в SKILL.md недопустим: провайдер разбирает frontmatter своим узким
// парсером, который требует, чтобы первая строка была ровно `---`.
const skillHasBom = skillBytes[0] === 0xEF && skillBytes[1] === 0xBB && skillBytes[2] === 0xBF
check('SKILL.md без BOM (BOM ломает разбор frontmatter)', !skillHasBom)
const skill = skillBytes.toString('utf8')
const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(skill)
check('SKILL.md начинается с frontmatter', frontmatter !== null)

if (frontmatter !== null) {
  const fields = new Map()
  for (const line of frontmatter[1].split('\n')) {
    const match = /^([A-Za-z][A-Za-z0-9_-]*):[ \t]*(.*)$/.exec(line.replace(/\r$/, ''))
    if (match !== null) fields.set(match[1], match[2].trim())
  }
  const name = fields.get('name')
  const description = fields.get('description')
  check('frontmatter: name', name === skillDirs[0]?.name, `${name} ≠ ${skillDirs[0]?.name}`)
  check('frontmatter: name в kebab-case', /^[a-z0-9]+(-[a-z0-9]+)*$/.test(name ?? ''), name)
  check('frontmatter: description', (description?.length ?? 0) > 80)
  check('frontmatter: whenToUse', (fields.get('whenToUse')?.length ?? 0) > 40)
  check('frontmatter: только известные поля', [...fields.keys()].every(key => ['name', 'description', 'whenToUse', 'metadata', 'disable-model-invocation', 'user-invocable'].includes(key)), [...fields.keys()].join(', '))
}

const expectedReferences = [
  'index.md',
  'configuration.md',
  'objects.md',
  'form.md',
  'spreadsheet.md',
  'dcs.md',
  'role.md',
  'subsystem.md',
  'extension.md',
  'xdto.md',
  'epf.md',
  'erf.md',
  'help.md',
  'support-state.md',
  'designer-cli.md',
]
const references = (await readdir(join(skillDir, 'references'))).filter(name => name.endsWith('.md')).sort()
for (const expected of expectedReferences) {
  check(`справочник ${expected}`, references.includes(expected))
}
check('лишних справочников нет', references.length === expectedReferences.length, references.join(', '))

// Каждый справочник из таблицы в SKILL.md должен существовать, и наоборот.
for (const expected of expectedReferences) {
  check(`SKILL.md ссылается на ${expected}`, skill.includes(`references/${expected}`))
}

// Каждый справочник обязан нести шапку с источником: материалы производные,
// и без ссылки на первоисточник их происхождение теряется.
for (const name of references) {
  const text = await readFile(join(skillDir, 'references', name), 'utf8')
  check(`references/${name}: шапка с источником`, text.startsWith('<!--') && text.includes('cc-1c-skills'))
  check(`references/${name}: не пустой`, text.length > 1000, `${text.length} символов`)
  check(`references/${name}: LF`, !text.includes('\r\n'))
}

// Заявленное в SKILL.md число справочников должно совпадать с фактическим.
const claim = /(?:пятнадцать|(\d+))\s+спецификац|Карта справочников/i.exec(skill)
check('SKILL.md содержит карту справочников', claim !== null)
const declaredCount = /пятнадцать\s+спецификаций/i.test(skill) ? 15 : undefined
if (declaredCount !== undefined) {
  check(`заявлено ${declaredCount} справочников, фактически ${references.length}`, declaredCount === references.length)
}

// Тело навыка — это инструкции, а не отчёт о прогоне.
check('SKILL.md не пустой', skill.length > 2000, `${skill.length} символов`)
check('SKILL.md: LF', !skill.includes('\r\n'))

// Ассет-валидатор: единственная исполняемая часть пакета. Статически проверяем
// то, что не требует запуска PowerShell: наличие, коды проверок, упоминание в
// теле навыка и отсутствие CRLF (скрипт читается хостом как текст).
{
  const assetRelative = join('skill', 'dsh-1c-xml-specs', 'assets', 'Test-DcsSchema.ps1')
  const assetPath = join(root, assetRelative)
  let assetBytes
  let assetText
  let assetExists = true
  try {
    assetBytes = await readFile(assetPath)
    assetText = assetBytes.toString('utf8').replace(/^\uFEFF/, '')
  } catch {
    assetExists = false
  }
  check('ассет Test-DcsSchema.ps1 существует', assetExists, assetRelative)

  if (assetExists) {
    // BOM обязателен: Windows PowerShell 5.1 без него читает .ps1 в системной
    // ANSI-кодировке, кириллица превращается в мусор и скрипт не разбирается.
    // Проверено на 5.1.26100: без BOM — 56 ошибок разбора.
    const hasBom = assetBytes[0] === 0xEF && assetBytes[1] === 0xBB && assetBytes[2] === 0xBF
    check('ассет: UTF-8 с BOM (без него PowerShell 5.1 не разбирает кириллицу)', hasBom)

    check('ассет: #Requires -Version 5.1', /^#Requires -Version 5\.1$/m.test(assetText))
    check('ассет: comment-based help', assetText.includes('.SYNOPSIS'))
    check('ассет: LF', !assetText.includes('\r\n'))
    check('ассет: > 8 КБ (все проверки на месте)', assetText.length > 8000, `${assetText.length} символов`)
    check('ассет: описан JsonPath', /\.PARAMETER JsonPath/.test(assetText))

    // Каждый объявленный код проверки должен встречаться в коде, а не только в
    // справке: справка расходится с реализацией незаметно.
    const declared = ['DCS000', 'DCS001', 'DCS002', 'DCS003', 'DCS004', 'DCS005', 'DCS006', 'DCS007', 'DCS008', 'DCS009', 'DCS010']
    for (const code of declared) {
      const uses = (assetText.match(new RegExp(`'${code}'`, 'g')) ?? []).length
      check(`ассет: код ${code} используется в проверке`, uses >= 1, `${uses} раз`)
    }

    // Тело навыка обязано сообщать модели, где лежит валидатор, иначе ассет
    // недостижим: провайдер отдаёт только путь к каталогу навыка.
    check('SKILL.md упоминает assets/Test-DcsSchema.ps1', skill.includes('assets/Test-DcsSchema.ps1'))
    check('SKILL.md описывает назначение валидатора', /валидатор|автопроверк/i.test(skill))

    // Проверки экранирования должны идти ДО разбора XML: «голый» & делает файл
    // неразбираемым, и после LoadXml код DCS008 сработать уже не может.
    const escapeIndex = assetText.indexOf('Test-Escaping -FilePath')
    const parseIndex = assetText.indexOf('$document.LoadXml($rawText)')
    check('ассет: экранирование проверяется до разбора XML',
      escapeIndex >= 0 && parseIndex >= 0 && escapeIndex < parseIndex,
      `escaping@${escapeIndex}, LoadXml@${parseIndex}`)
  }
}

// Провайдер обязан отдавать invocation в обоих методах: реестр читает
// skill.invocation.modelInvocable без проверки, а подставляет политику только
// для ctx.skills.register(). Кандидат без неё роняет ход.
const host = await readFile(join(root, 'lib', 'index.js'), 'utf8')
check('lib/index.js объявляет политику вызова', /INVOCATION\s*=/.test(host))
const policyUses = (host.match(/invocation:\s*\{\s*\.\.\.INVOCATION\s*\}/g) ?? []).length
check('invocation отдан в обеих ветках (list и get)', policyUses >= 2, String(policyUses))
// Политика не должна отдаваться общим объектом: правка одного результата
// иначе повлияет на следующий вызов.
check('политика не отдаётся по ссылке', !/invocation:\s*INVOCATION\b/.test(host))
check('lib/index.js экспортирует inject', /export const inject\s*=\s*\['skills'\]/.test(host))
check('lib/index.js экспортирует apply', /export function apply\s*\(/.test(host))
check('lib/index.js: LF', !host.includes('\r\n'))

for (const { label, ok } of checks) {
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${label}`)
}
console.log(`\n${checks.length - failures.length}/${checks.length} проверок пройдено`)
if (failures.length > 0) {
  console.error(`\nПровалено:\n${failures.map(failure => `  - ${failure}`).join('\n')}`)
  process.exit(1)
}
