#!/usr/bin/env node
/**
 * Проверки SVG-файлов пакета: иконка и картинка сведений.
 *
 * Ограничения взяты из требований Plugin Manager: иконка 36×36 без скриптов,
 * стилей и внешних ссылок, картинка сведений — растр или SVG в разумном
 * размере, без встроенных растров.
 *
 * Запуск: node scripts/check-svg.mjs
 */

import { readFile, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const failures = []
const checks = []

function check(label, condition, detail) {
  checks.push({ label, ok: condition, detail })
  if (!condition) failures.push(`${label}${detail === undefined ? '' : `: ${detail}`}`)
}

const FORBIDDEN = [
  '<script',
  '<style',
  'foreignObject',
  'onload=',
  'onclick=',
  'xlink:href="http',
  'href="http',
  '<iframe',
  '<animate',
]

async function inspectSvg(relativePath, { expectSize, maxBytes }) {
  const path = join(root, relativePath)
  const info = await stat(path)
  const text = await readFile(path, 'utf8')
  check(`${relativePath}: < ${Math.round(maxBytes / 1024)} КиБ`, info.size < maxBytes, `${info.size} байт`)
  check(`${relativePath}: начинается с <svg`, text.trimStart().startsWith('<svg'))
  check(`${relativePath}: закрыт`, text.trimEnd().endsWith('</svg>'))
  check(`${relativePath}: есть viewBox`, /viewBox="[^"]+"/.test(text))
  check(`${relativePath}: есть aria-label`, /aria-label="[^"]+"/.test(text))
  for (const token of FORBIDDEN) {
    check(`${relativePath}: без ${token}`, !text.includes(token))
  }
  check(`${relativePath}: LF`, !text.includes('\r\n'))
  if (expectSize !== undefined) {
    check(`${relativePath}: ${expectSize}`, text.includes(`width="${expectSize.split('x')[0]}"`) && text.includes(`height="${expectSize.split('x')[1]}"`))
  }
  // Незакрытые теги — частая ошибка рукописного SVG.
  const opens = (text.match(/<(?!\/)(?!\?)(?!!)[a-zA-Z]+/g) ?? []).length
  const selfClosing = (text.match(/\/>/g) ?? []).length
  const closes = (text.match(/<\/[a-zA-Z]+>/g) ?? []).length
  check(`${relativePath}: теги сбалансированы`, opens === selfClosing + closes, `открыто ${opens}, самозакрыто ${selfClosing}, закрыто ${closes}`)
  return text
}

const icon = await inspectSvg('icon.svg', { expectSize: '36x36', maxBytes: 256 * 1024 })

// Плитку рисует Plugin Manager: иконка не должна заливать весь холст целиком.
const fullBleedFill = /<rect[^>]*width="36"[^>]*height="36"[^>]*fill="(?!none|#fff|url\()/.test(icon)
check('icon.svg: не заливает весь холст', !fullBleedFill)
// Контраст: у иконки должен быть собственный фон и обводка.
check('icon.svg: есть подложка со скруглением', /rx="8"/.test(icon))
check('icon.svg: есть обводка', /stroke="#[0-9a-fA-F]{3,6}"/.test(icon))

for (const preview of ['docs/preview.svg']) {
  const text = await inspectSvg(preview, { maxBytes: 1024 * 1024 })
  check(`${preview}: без встроенных растров`, !text.includes('<image') && !text.includes('data:image'))
}

for (const { label, ok } of checks) {
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${label}`)
}
console.log(`\n${checks.length - failures.length}/${checks.length} проверок пройдено`)
if (failures.length > 0) {
  console.error(`\nПровалено:\n${failures.map(failure => `  - ${failure}`).join('\n')}`)
  process.exit(1)
}
