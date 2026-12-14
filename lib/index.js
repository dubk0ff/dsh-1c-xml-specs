/**
 * Хост-половина бандла `dsh-1c-xml-specs`.
 *
 * Плагин регистрирует в реестре навыков DSH (`ctx.skills`) один навык —
 * справочник по XML-форматам выгрузки 1С:Предприятие 8.3, — читая тело
 * `SKILL.md` и каталог `references/` прямо из файлов пакета.
 *
 * Почему провайдер, а не `ctx.skills.register()`:
 *
 * - `register()` принимает готовое тело навыка в память, а `resourceBase` у
 *   такого навыка либо отсутствует, либо непрозрачен. Справочники в
 *   `references/` — 600 КБ Markdown на пятнадцать тем; втаскивать их в
 *   каталог нельзя, а без честного `resourceBase` модель не знает, откуда
 *   их читать.
 * - Провайдер отдаёт `resourceBase: { kind: 'directory', path }`, поэтому
 *   загрузчик навыка сообщает модели абсолютный путь к `references/`, и та
 *   открывает нужный файл обычным инструментом чтения.
 * - `list()` читает только frontmatter, `get()` — тело. Правка `SKILL.md` или
 *   справочника не требует переустановки плагина: `get()` всегда читает файл
 *   заново, а `invalidate()` сбрасывает кэш каталога.
 *
 * Провайдер синхронный и локальный: ни сети, ни фоновых задач, ни состояния
 * между вызовами. `control.signal` прерывает чтение файлов, `invalidate()`
 * вызывается наблюдателем за файлами пакета.
 *
 * @module dsh-1c-xml-specs
 */

import { readFile as readFileAsync, readdir, stat as statAsync } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { watch } from 'node:fs'

/** Имя провайдера в реестре навыков. `runtime` зарезервировано реестром. */
const PROVIDER_NAME = 'dsh-1c-xml-specs'

/** Относительный путь к каталогу, в котором лежат каталоги навыков. */
const SKILL_ROOT = 'skill'

/** Имя файла с телом навыка. */
const SKILL_FILENAME = 'SKILL.md'

/** Ограничение на размер одного файла навыка, байт. */
const MAX_SKILL_BYTES = 1024 * 1024

/**
 * Политика вызова навыка.
 *
 * Поле обязательно, и это не формальность: `SkillSummary.invocation` в реестре
 * объявлено необязательным только на входе `ctx.skills.register()`, где реестр
 * подставляет значения по умолчанию. Провайдер обязан вернуть его сам —
 * `toSummary()` копирует `invocation` из кандидата как есть, а
 * `validateInvocation()` молча пропускает `undefined`. Дальше `isModelInvocable()`
 * читает `skill.invocation.modelInvocable` и падает на `undefined` с
 * «Cannot read properties of undefined (reading 'modelInvocable')», ломая ход.
 */
const INVOCATION = Object.freeze({ modelInvocable: true, userInvocable: true })

/**
 * Регистрация сервиса `skills` как жёсткой зависимости плагина.
 *
 * Реестр навыков — обязательное условие работы: без него плагину некуда
 * регистрировать провайдера, и он должен остаться неактивным, а не падать.
 */
export const inject = ['skills']

/**
 * Зарегистрировать провайдер навыков 1С на `ctx.skills`.
 *
 * @param {object} ctx контекст плагина; `skills` объявлен в `inject`, поэтому
 *   сервис гарантированно присутствует к моменту вызова.
 * @param {object} [config] настройки строки плагина.
 * @param {string} [config.skillName] имя навыка в каталоге сессии; должно
 *   совпадать с именем каталога в `skill/`.
 * @param {string} [config.skillRoot] каталог навыков внутри пакета.
 * @param {boolean} [config.watch] следить за файлами пакета и сбрасывать кэш
 *   каталога при их изменении; по умолчанию `true`.
 * @returns {void}
 */
export function apply(ctx, config = {}) {
  const skillRoot = resolve(
    fileURLToPath(new URL('.', import.meta.url)),
    '..',
    config.skillRoot ?? SKILL_ROOT,
  )
  const skillName = config.skillName ?? PROVIDER_NAME

  ctx.skills.registerProvider(control => new XmlSpecsSkillProvider(
    ctx,
    control,
    skillRoot,
    skillName,
    config.watch !== false,
  ))
}

/**
 * Провайдер одного навыка, читаемого из файлов пакета.
 *
 * Каталог строится лениво и кэшируется до ближайшего `invalidate()`. Тело
 * навыка не кэшируется никогда: каждый `get()` перечитывает файл, поэтому
 * правка текста видна следующему вызову без сброса чего-либо.
 */
class XmlSpecsSkillProvider {
  /**
   * @param {object} ctx контекст плагина, нужен только для лога.
   * @param {{ signal: AbortSignal, invalidate: () => void }} control управление
   *   регистрацией, переданное реестром.
   * @param {string} skillRoot каталог, содержащий каталоги навыков.
   * @param {string} skillName имя каталога навыка.
   * @param {boolean} watchFiles следить ли за файлами пакета.
   */
  constructor(ctx, control, skillRoot, skillName, watchFiles) {
    this.name = PROVIDER_NAME
    this.ctx = ctx
    this.control = control
    this.skillRoot = skillRoot
    this.skillName = skillName
    this.catalog = undefined
    this.watcher = undefined
    this.disposed = false
    control.signal.addEventListener('abort', () => { this.dispose() }, { once: true })
    if (watchFiles) this.startWatching()
  }

  /**
   * Перечислить навыки пакета.
   *
   * @returns {Promise<object[]>} кандидаты с адресом каталога справочников;
   *   пустой массив, если каталог навыков отсутствует или повреждён — реестр
   *   не должен падать из-за одного нечитаемого навыка.
   */
  async list() {
    if (this.disposed) return []
    const entries = await this.entries()
    return entries.map(entry => ({
      name: entry.name,
      description: entry.description,
      ...entry.whenToUse === undefined ? {} : { whenToUse: entry.whenToUse },
      invocation: { ...INVOCATION },
      source: 'bundled',
      provider: PROVIDER_NAME,
      rank: 600,
      locator: { bodyPath: entry.bodyPath, directory: entry.directory },
      resourceBase: { kind: 'directory', path: entry.directory },
    }))
  }

  /**
   * Загрузить тело навыка.
   *
   * @param {object} candidate кандидат, ранее возвращённый `list()`.
   * @returns {Promise<object|undefined>} полное определение навыка или
   *   `undefined`, если файл исчез.
   */
  async get(candidate) {
    const locator = candidate.locator
    const content = await this.readBody(locator.bodyPath)
    if (content === undefined) {
      this.control.invalidate()
      return undefined
    }
    const entry = (await this.entries()).find(item => item.bodyPath === locator.bodyPath)
    if (entry === undefined) return undefined
    return {
      name: entry.name,
      description: entry.description,
      ...entry.whenToUse === undefined ? {} : { whenToUse: entry.whenToUse },
      invocation: { ...INVOCATION },
      source: 'bundled',
      provider: PROVIDER_NAME,
      path: locator.bodyPath,
      resourceBase: { kind: 'directory', path: locator.directory },
      content,
    }
  }

  /**
   * Снять наблюдатель за файлами. Идемпотентно.
   *
   * @returns {void}
   */
  dispose() {
    this.disposed = true
    this.watcher?.close()
    this.watcher = undefined
  }

  /**
   * Каталог навыка: лениво прочитанный и закэшированный.
   *
   * @returns {Promise<object[]>} ноль или один элемент.
   */
  async entries() {
    if (this.catalog !== undefined) return this.catalog
    const entry = await this.readSkillDirectory(this.skillRoot, this.skillName)
    this.catalog = entry === undefined ? [] : [entry]
    return this.catalog
  }

  /**
   * Прочитать `SKILL.md` одного навыка и разобрать его frontmatter.
   *
   * @param {string} root каталог, содержащий каталоги навыков.
   * @param {string} name ожидаемое имя каталога и навыка.
   * @returns {Promise<object|undefined>} описание навыка или `undefined`, если
   *   файл отсутствует либо невалиден; причина пишется в лог хоста.
   */
  async readSkillDirectory(root, name) {
    const directory = join(root, name)
    const bodyPath = join(directory, SKILL_FILENAME)
    const raw = await this.readBody(bodyPath)
    if (raw === undefined) {
      this.warn(`навык не найден: ${bodyPath}`)
      return undefined
    }
    const parsed = parseFrontmatter(raw)
    if (parsed === undefined) {
      this.warn(`у файла ${bodyPath} нет корректного YAML frontmatter с полями name и description`)
      return undefined
    }
    if (parsed.name !== name) {
      this.warn(`имя навыка в ${bodyPath} — "${parsed.name}", а каталог называется "${name}"; используется имя из frontmatter`)
    }
    return {
      name: parsed.name,
      description: parsed.description,
      ...parsed.whenToUse === undefined ? {} : { whenToUse: parsed.whenToUse },
      bodyPath,
      directory,
    }
  }

  /**
   * Прочитать файл навыка с проверкой размера.
   *
   * @param {string} path абсолютный путь к файлу.
   * @returns {Promise<string|undefined>} содержимое или `undefined`.
   */
  async readBody(path) {
    if (this.control.signal.aborted) return undefined
    try {
      const info = await statAsync(path)
      if (!info.isFile() || info.size > MAX_SKILL_BYTES) {
        this.warn(`файл ${path} пропущен: не файл или больше ${MAX_SKILL_BYTES} байт`)
        return undefined
      }
      const text = await readFileAsync(path, 'utf8')
      return text.trim() === '' ? undefined : text
    } catch (error) {
      if (isAbsent(error)) return undefined
      this.warn(`не удалось прочитать ${path}: ${message(error)}`)
      return undefined
    }
  }

  /**
   * Следить за каталогом навыков, чтобы правка `SKILL.md` сбрасывала кэш
   * каталога. Наблюдатель необязателен: при сбое плагин продолжает работать
   * без него, а `get()` всё равно читает файл заново.
   *
   * @returns {void}
   */
  startWatching() {
    try {
      this.watcher = watch(this.skillRoot, { persistent: false, recursive: true }, () => {
        this.catalog = undefined
        this.control.invalidate()
      })
      this.watcher.on('error', error => {
        this.warn(`наблюдение за ${this.skillRoot} остановлено: ${message(error)}`)
        this.watcher?.close()
        this.watcher = undefined
      })
    } catch (error) {
      this.warn(`наблюдение за ${this.skillRoot} недоступно: ${message(error)}`)
    }
  }

  /**
   * Записать предупреждение в лог хоста.
   *
   * @param {string} text текст без префикса провайдера.
   * @returns {void}
   */
  warn(text) {
    this.ctx.logger?.warn?.(`${PROVIDER_NAME}: ${text}`)
  }
}

/**
 * Прочитать необязательные строковые поля frontmatter.
 *
 * Разбор намеренно узкий: только однострочные скаляры `name`, `description` и
 * `whenToUse`. Полноценный YAML здесь не нужен — реестр читает те же три поля,
 * а многострочные значения сделали бы каталог непредсказуемым.
 *
 * @param {string} raw содержимое файла навыка.
 * @returns {{ name: string, description: string, whenToUse?: string }|undefined}
 *   разобранные поля или `undefined`, если frontmatter отсутствует или в нём
 *   нет `name` либо `description`.
 */
function parseFrontmatter(raw) {
  const firstLineEnd = raw.indexOf('\n')
  if (firstLineEnd < 0) return undefined
  if (raw.slice(0, firstLineEnd).replace(/\r$/, '') !== '---') return undefined
  let lineStart = firstLineEnd + 1
  let closing = -1
  while (lineStart <= raw.length) {
    const nextNewline = raw.indexOf('\n', lineStart)
    const lineEnd = nextNewline < 0 ? raw.length : nextNewline
    if (raw.slice(lineStart, lineEnd).replace(/\r$/, '') === '---') { closing = lineStart; break }
    if (nextNewline < 0) break
    lineStart = nextNewline + 1
  }
  if (closing < 0) return undefined
  const fields = new Map()
  for (const line of raw.slice(firstLineEnd + 1, closing).split('\n')) {
    const match = /^([A-Za-z][A-Za-z0-9_-]*):[ \t]*(.*)$/.exec(line.replace(/\r$/, ''))
    if (match === null) continue
    fields.set(match[1], unquote(match[2].trim()))
  }
  const name = fields.get('name')
  const description = fields.get('description')
  if (name === undefined || name === '' || description === undefined || description === '') return undefined
  const whenToUse = fields.get('whenToUse')
  return { name, description, ...whenToUse === undefined || whenToUse === '' ? {} : { whenToUse } }
}

/**
 * Снять обрамляющие кавычки однострочного YAML-скаляра.
 *
 * @param {string} value значение из строки frontmatter.
 * @returns {string} значение без внешних кавычек.
 */
function unquote(value) {
  if (value.length < 2) return value
  const first = value[0]
  const last = value[value.length - 1]
  if ((first === '"' && last === '"') || (first === "'" && last === "'")) return value.slice(1, -1)
  return value
}

/**
 * Отличить «файла нет» от настоящей ошибки чтения.
 *
 * @param {unknown} error ошибка файловой операции.
 * @returns {boolean} true, если путь отсутствует.
 */
function isAbsent(error) {
  const code = error?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/**
 * Текст ошибки для лога хоста.
 *
 * @param {unknown} error ошибка.
 * @returns {string} сообщение.
 */
function message(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Список файлов справочников — для проверок пакета и диагностики.
 *
 * @param {string} skillDirectory каталог навыка.
 * @returns {Promise<string[]>} отсортированные имена `.md` файлов.
 */
export async function listReferences(skillDirectory) {
  try {
    const entries = await readdir(join(skillDirectory, 'references'))
    return entries.filter(name => name.endsWith('.md')).sort()
  } catch {
    return []
  }
}
