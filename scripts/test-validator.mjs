#!/usr/bin/env node
/**
 * Прогоняет скрипт-валидатор `skill/dsh-1c-xml-specs/assets/Test-DcsSchema.ps1`
 * по фикстурам и сверяет код выхода и набор сработавших проверок.
 *
 * Валидатор — единственная часть пакета, которая исполняется, поэтому проверять
 * его нужно исполнением, а не чтением. Фикстуры намеренно содержат все коды сразу:
 * одна «хорошая» схема (не должна давать ни одного замечания) и несколько битых.
 *
 * Запуск: node scripts/test-validator.mjs
 *         node scripts/test-validator.mjs --require   (падать, если PowerShell нет)
 *
 * Скрипт запускает PowerShell с stdio: 'ignore' и читает результат из файла:
 * перехват вывода через канал в ограниченных песочницах недоступен.
 */

import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const validator = join(root, 'skill', 'dsh-1c-xml-specs', 'assets', 'Test-DcsSchema.ps1')
const fixtures = join(root, 'tests', 'fixtures', 'dcs')
const requireShell = process.argv.includes('--require')

const failures = []
const checks = []

function check(label, condition, detail) {
  checks.push({ label, ok: condition, detail })
  if (!condition) failures.push(`${label}${detail === undefined ? '' : `: ${detail}`}`)
}

/**
 * Найти доступный PowerShell. PowerShell 7 (pwsh) предпочтителен, но валидатор
 * написан под 5.1 и работает в обоих.
 */
function findShell() {
  for (const candidate of ['pwsh', 'powershell']) {
    const probe = spawnSync(candidate, ['-NoProfile', '-Command', 'exit 0'], { stdio: 'ignore' })
    if (probe.error === undefined && probe.status === 0) return candidate
  }
  return undefined
}

const shell = findShell()
if (shell === undefined) {
  const message = 'PowerShell не найден — проверки валидатора пропущены'
  if (requireShell) {
    console.error(`FAIL  ${message}`)
    process.exit(1)
  }
  console.log(`  skip  ${message}`)
  console.log('\n0/0 проверок пройдено (валидатор не проверялся)')
  process.exit(0)
}

console.log(`  ok   найден PowerShell: ${shell}`)

/**
 * ConvertTo-Json сохраняет регистр имён свойств как объявлено (`File`, `Code`),
 * поэтому отчёт приводится к нижнему регистру один раз здесь.
 */
function normalizeReport(payload) {
  return {
    checkedFiles: payload.checkedFiles ?? payload.CheckedFiles,
    errorCount: payload.errorCount ?? payload.ErrorCount,
    warningCount: payload.warningCount ?? payload.WarningCount,
    findings: (payload.findings ?? payload.Findings ?? []).map(finding => ({
      severity: finding.Severity ?? finding.severity,
      code: finding.Code ?? finding.code,
      file: finding.File ?? finding.file,
      line: finding.Line ?? finding.line,
      message: finding.Message ?? finding.message,
    })),
  }
}

async function readReport(path) {
  return normalizeReport(JSON.parse(await readFile(path, 'utf8')))
}

/** Случаи: файл фикстуры, ожидаемый код выхода, ожидаемые коды проверок. */
const cases = [
  { fixture: 'valid.xml', exit: 0, codes: [], note: 'хорошая схема не даёт замечаний' },
  {
    fixture: 'broken.xml',
    exit: 1,
    codes: ['DCS001', 'DCS002', 'DCS003', 'DCS004', 'DCS005', 'DCS006', 'DCS007'],
    note: ' все семь структурных кодов сразу',
  },
  { fixture: 'no-bom.xml', exit: 1, codes: ['DCS009'], note: 'нет BOM у макета' },
  { fixture: 'Form.xml', exit: 0, codes: [], note: 'Form.xml без BOM — норма' },
  { fixture: 'form-with-bom/Form.xml', exit: 1, codes: ['DCS009'], note: 'Form.xml с BOM — нарушение' },
  { fixture: 'bare-amp.xml', exit: 1, codes: ['DCS000', 'DCS008'], note: '«голый» & объясняет отказ разбора' },
]

const scratch = await mkdtemp(join(tmpdir(), 'dcs-validator-'))

try {
  for (const testCase of cases) {
    const fixturePath = join(fixtures, testCase.fixture)
    const outPath = join(scratch, `${testCase.fixture.replace(/[\\/]/g, '_')}.json`)

    const result = spawnSync(shell, [
      '-NoProfile',
      '-File', validator,
      '-Path', fixturePath,
      '-JsonPath', outPath,
    ], { stdio: 'ignore' })

    const label = `${testCase.fixture} (${testCase.note})`

    if (result.error !== undefined) {
      check(label, false, `не удалось запустить: ${result.error.message}`)
      continue
    }

    check(`${label}: код выхода ${testCase.exit}`, result.status === testCase.exit, `получен ${result.status}`)

    let payload
    try {
      payload = await readReport(outPath)
    } catch (error) {
      check(`${label}: отчёт JSON прочитан`, false, error.message)
      continue
    }

    const codes = [...new Set(payload.findings.map(f => f.code))].sort()
    const expected = [...new Set(testCase.codes)].sort()
    check(
      `${label}: сработали проверки [${expected.join(', ') || '—'}]`,
      codes.join(',') === expected.join(','),
      `получено [${codes.join(', ') || '—'}]`,
    )

    check(`${label}: замечаний в отчёте столько же, сколько ошибок`, payload.findings.length === payload.errorCount,
      `findings ${payload.findings.length}, errorCount ${payload.errorCount}`)

    // Каждое замечание должно указывать файл и ненулевую строку: без них отчёт
    // бесполезен — смысл проверки в том, чтобы сразу идти в нужное место.
    for (const finding of payload.findings) {
      check(`${label}: у ${finding.code} указана строка`, typeof finding.line === 'number' && finding.line > 0, `line=${finding.line}`)
    }
  }

  // Каталог целиком: проверка обхода и что хорошая схема не даёт ложных срабатываний.
  {
    const outPath = join(scratch, 'dir.json')
    const result = spawnSync(shell, [
      '-NoProfile', '-File', validator, '-Path', fixtures, '-JsonPath', outPath,
    ], { stdio: 'ignore' })

    check('обход каталога: код выхода 1', result.status === 1, `получен ${result.status}`)

    const payload = await readReport(outPath)
    check('обход каталога: проверены все 6 файлов', payload.checkedFiles === 6, String(payload.checkedFiles))
    check('обход каталога: valid.xml не упомянут',
      !payload.findings.some(f => (f.file ?? '').endsWith('valid.xml')),
      payload.findings.filter(f => (f.file ?? '').endsWith('valid.xml')).map(f => f.code).join(', '))
  }
} finally {
  await rm(scratch, { recursive: true, force: true })
}

for (const { label, ok } of checks) {
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${label}`)
}
console.log(`\n${checks.length - failures.length}/${checks.length} проверок пройдено`)
if (failures.length > 0) {
  console.error(`\nПровалено:\n${failures.map(failure => `  - ${failure}`).join('\n')}`)
  process.exit(1)
}
