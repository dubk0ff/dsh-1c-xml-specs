#Requires -Version 5.1
<#
.SYNOPSIS
    Проверяет макет схемы компоновки данных (DataCompositionSchema) 1С по правилам,
    нарушение которых даёт «Ошибка преобразования данных XDTO» или молча пустой отчёт.

.DESCRIPTION
    Проверки — по одной на каждую ошибку, стоившую лишнего прогона сборки:

      DCS001  dataPath/field пустые или не совпадают
      DCS002  псевдоним поля или имя источника входит в чёрный список имён метаданных
      DCS003  поле набора не подтверждается выборкой запроса
      DCS004  ссылка dcsset:field на поле, которого нет в наборе
      DCS005  недопустимое значение use (допустимы только Always и Auto)
      DCS006  нарушен порядок дочерних элементов <parameter>
      DCS007  двойное экранирование &amp;amp;
      DCS008  «голый» & вне CDATA и комментариев
      DCS009  BOM не соответствует типу файла

    Плюс DCS000 — XML не разбирается (это первопричина: пока файл не читается,
    остальные проверки не выполняются) и DCS010 — неизвестный дочерний элемент
    <parameter>.

    Что проверка НЕ делает и почему:
      * не запускает платформу и не читает конфигурацию, если не передан -ConfigRoot;
      * DCS003 намеренно двухуровневая: если имя поля вообще не встречается в запросе —
        это ошибка, а если встречается, но не как псевдоним выборки (пакетные запросы,
        авторазметка {}) — предупреждение. Иначе проверка давала бы ложные отказы;
      * dcsset:use и dcscor:use — булевы, под правило DCS005 не подпадают.

    Коды выхода: 0 — ошибок нет, 1 — есть, 2 — ошибка вызова или чтения.

.PARAMETER Path
    Файл или каталог. Каталог обходится рекурсивно по *.xml и *.bsl: для каждого файла
    проверяется BOM, а полный набор проверок — для тех, чей корневой элемент
    DataCompositionSchema.

.PARAMETER ConfigRoot
    Необязательный каталог XML-выгрузки конфигурации. Из него собираются имена объектов
    метаданных, которые тоже попадают в чёрный список DCS002 (по смыслу проверки —
    «псевдонимы не должны совпадать с именами метаданных конфигурации»).

.PARAMETER ExtraBlacklist
    Дополнительные имена для чёрного списка DCS002.

.PARAMETER IgnoreField
    Имена полей, исключаемые из DCS003 и DCS004.

.PARAMETER IgnoreFieldReference
    Значения dcsset:field, исключаемые из DCS004 (например, служебные пути конфигурации).

.PARAMETER AllowDataPathFieldMismatch
    Понижает DCS001 до предупреждения: расхождение dataPath и field считается
    допустимым. По умолчанию — ошибка (проверка на этом и настаивает: в спецификации
    сказано, что field «может отличаться», но на практике расхождение ломало сборку).

.PARAMETER SkipQueryAliasCheck
    Отключает DCS003 полностью.

.PARAMETER NoBomCheck
    Отключает DCS009.

.PARAMETER Json
    Выводит результат одним объектом JSON вместо текста.

.PARAMETER JsonPath
    Записывает результат в файл JSON по указанному пути. Текстовая сводка при этом
    всё равно печатается, а код выхода не меняется. Удобно для CI и для сред, где
    перехват стандартного вывода через канал недоступен.

.OUTPUTS
    Текст (по умолчанию) или JSON. Код выхода 1 при наличии хотя бы одной ошибки.

.EXAMPLE
    .\Test-DcsSchema.ps1 .\src\erf\МойОтчёт\Templates\ОсновнаяСхемаКомпоновкиДанных\Ext\Template.xml

.EXAMPLE
    .\Test-DcsSchema.ps1 .\src\cf -ConfigRoot .\src\cf

.EXAMPLE
    .\Test-DcsSchema.ps1 .\Template.xml -Json | ConvertFrom-Json
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true, Position = 0)]
    [string]$Path,

    [string]$ConfigRoot,

    [string[]]$ExtraBlacklist = @(),

    [string[]]$IgnoreField = @(),

    [string[]]$IgnoreFieldReference = @(),

    [switch]$AllowDataPathFieldMismatch,

    [switch]$SkipQueryAliasCheck,

    [switch]$NoBomCheck,

    [switch]$Json,

    [string]$JsonPath
)

Set-StrictMode -Version 3.0
$ErrorActionPreference = 'Stop'

# ---------------------------------------------------------------------------
# Константы
# ---------------------------------------------------------------------------

$NS_SCHEMA = 'http://v8.1c.ru/8.1/data-composition-system/schema'
$NS_SETTINGS = 'http://v8.1c.ru/8.1/data-composition-system/settings'
$NS_XSI = 'http://www.w3.org/2001/XMLSchema-instance'

# Порядок дочерних элементов <parameter> (xs:sequence). Раздел 8 спецификации.
$PARAMETER_ORDER = @(
    'name', 'title', 'valueType', 'value', 'useRestriction', 'expression', 'availableValue',
    'valueListAllowed', 'availableAsField', 'functionalOptionsParameter', 'inputParameters',
    'denyIncompleteValues', 'use'
)

# Имена видов метаданных языка запросов. Псевдоним поля, совпадающий с таким именем,
# разбирается платформой неоднозначно.
$METADATA_KEYWORDS = @(
    'Справочник', 'Документ', 'РегистрСведений', 'РегистрНакопления', 'РегистрБухгалтерии',
    'РегистрРасчета', 'ПланВидовХарактеристик', 'ПланСчетов', 'ПланВидовРасчета',
    'БизнесПроцесс', 'Задача', 'ПланОбмена', 'Отчет', 'Обработка', 'Перечисление',
    'Константа', 'ЖурналДокументов', 'ОпределяемыйТип', 'ВнешнийИсточникДанных',
    'Последовательность', 'КритерийОтбора', 'ОбщаяКоманда',
    # Английские написания — конфигурации бывают двуязычными.
    'Catalog', 'Document', 'InformationRegister', 'AccumulationRegister', 'AccountingRegister',
    'CalculationRegister', 'ChartOfCharacteristicTypes', 'ChartOfAccounts', 'ChartOfCalculationTypes',
    'BusinessProcess', 'Task', 'ExchangePlan', 'Report', 'DataProcessor', 'Enum', 'Constant',
    'DocumentJournal', 'DefinedType', 'ExternalDataSource', 'Sequence', 'FilterCriterion'
)

$script:Findings = New-Object System.Collections.Generic.List[object]
$script:CheckedFiles = 0
$script:SkippedNotes = New-Object System.Collections.Generic.List[string]

# ---------------------------------------------------------------------------
# Служебные функции
# ---------------------------------------------------------------------------

function Add-Finding {
    param(
        [ValidateSet('Error', 'Warning')][string]$Severity,
        [string]$Code,
        [string]$File,
        [int]$Line,
        [string]$Message
    )
    $script:Findings.Add([pscustomobject]@{
            Severity = $Severity
            Code     = $Code
            File     = $File
            Line     = $Line
            Message  = $Message
        })
}

function Test-WordChar {
    param([char]$Character)
    return [bool]($Character -match '[0-9A-Za-zА-Яа-яЁё_]')
}

# Карта начал строк: смещение -> номер строки без повторного прохода по тексту.
function New-LineMap {
    param([string]$Text)
    $starts = New-Object System.Collections.Generic.List[int]
    $starts.Add(0)
    for ($i = 0; $i -lt $Text.Length; $i++) {
        if ($Text[$i] -eq "`n") { $starts.Add($i + 1) }
    }
    return $starts.ToArray()
}

function Get-LineFromOffset {
    param([int[]]$LineMap, [int]$Offset)
    if ($Offset -lt 0) { return 0 }
    $lo = 0; $hi = $LineMap.Length - 1; $best = 0
    while ($lo -le $hi) {
        $mid = [int](($lo + $hi) / 2)
        if ($LineMap[$mid] -le $Offset) { $best = $mid; $lo = $mid + 1 } else { $hi = $mid - 1 }
    }
    return $best + 1
}

# Номер строки по значению элемента. Номера строк для разобранного DOM берутся
# поиском по тексту, поэтому «лучшее приближение», а не гарантия: у повторяющихся
# значений это будет первое вхождение.
function Get-LineOfValue {
    param([string]$Text, [int[]]$LineMap, [string]$Value)
    if ([string]::IsNullOrEmpty($Value)) { return 0 }
    $needle = '>' + $Value + '<'
    $idx = $Text.IndexOf($needle, [System.StringComparison]::Ordinal)
    if ($idx -lt 0) { return 0 }
    return (Get-LineFromOffset -LineMap $LineMap -Offset $idx)
}

# Номер строки по самому элементу: нужен там, где InnerText пуст (у элемента только
# дочерние узлы) — например у <valueType>. Ищем по началу OuterXml, от длинного
# фрагмента к короткому.
function Get-LineOfElement {
    param([string]$Text, [int[]]$LineMap, [System.Xml.XmlNode]$Node)
    $outer = $Node.OuterXml
    if (-not [string]::IsNullOrEmpty($outer)) {
        foreach ($len in @(80, 40, 20)) {
            if ($outer.Length -lt $len) { continue }
            $idx = $Text.IndexOf($outer.Substring(0, $len), [System.StringComparison]::Ordinal)
            if ($idx -ge 0) { return (Get-LineFromOffset -LineMap $LineMap -Offset $idx) }
        }
    }
    $idx = $Text.IndexOf('<' + $Node.LocalName, [System.StringComparison]::Ordinal)
    if ($idx -ge 0) { return (Get-LineFromOffset -LineMap $LineMap -Offset $idx) }
    return 0
}

# Номер строки ошибки разбора XML. LoadXml оборачивает XmlException в
# MethodInvocationException, поэтому LineNumber ищем по всей цепочке вложенных
# исключений, а если свойства нет — в тексте сообщения.
function Get-ExceptionLine {
    param($Exception)
    $ex = $Exception
    while ($null -ne $ex) {
        $prop = $ex.PSObject.Properties['LineNumber']
        if ($null -ne $prop -and $null -ne $prop.Value) {
            $n = 0
            if ([int]::TryParse([string]$prop.Value, [ref]$n) -and $n -gt 0) { return $n }
        }
        if ($null -ne $ex.Message) {
            $m = [regex]::Match($ex.Message, '(?:Line|Строка|строка)\s+(\d+)')
            if ($m.Success) { return [int]$m.Groups[1].Value }
        }
        $ex = $ex.InnerException
    }
    return 0
}

# ---------------------------------------------------------------------------
# Разбор текста запроса
# ---------------------------------------------------------------------------

# Карта глубины скобок по символам: строковые литералы и комментарии // не считаются.
function Get-DepthMap {
    param([string]$Text)
    $depth = [int[]]::new($Text.Length)
    $d = 0
    $inString = $false
    $inComment = $false
    for ($i = 0; $i -lt $Text.Length; $i++) {
        $c = $Text[$i]
        if ($inComment) {
            if ($c -eq "`n") { $inComment = $false }
            $depth[$i] = $d
            continue
        }
        if ($inString) {
            if ($c -eq '"') {
                if (($i + 1) -lt $Text.Length -and $Text[$i + 1] -eq '"') {
                    $depth[$i] = $d; $i++; $depth[$i] = $d; continue
                }
                $inString = $false
            }
            $depth[$i] = $d
            continue
        }
        if ($c -eq '"') { $inString = $true; $depth[$i] = $d; continue }
        if ($c -eq '/' -and ($i + 1) -lt $Text.Length -and $Text[$i + 1] -eq '/') {
            $inComment = $true; $depth[$i] = $d; continue
        }
        if ($c -eq '(') { $depth[$i] = $d; $d++; continue }
        if ($c -eq ')') { $d--; if ($d -lt 0) { $d = 0 }; $depth[$i] = $d; continue }
        $depth[$i] = $d
    }
    return , $depth
}

# Последний запрос пакета: результат СКД даёт именно он.
function Get-FinalQuerySegment {
    param([string]$Query)
    $parts = [regex]::Split($Query, ';\s*/{2,}')
    for ($i = $parts.Length - 1; $i -ge 0; $i--) {
        if ($parts[$i].Trim() -ne '') { return $parts[$i] }
    }
    return $Query
}

# Псевдонимы выборки: явные (КАК <имя>) и неявные (последний сегмент пути).
# Возвращает два набора: псевдонимы и все идентификаторы запроса.
function Get-QueryNames {
    param([string]$Query)

    $aliases = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    $identifiers = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)

    foreach ($m in [regex]::Matches($Query, '[0-9A-Za-zА-Яа-яЁё_][0-9A-Za-zА-Яа-яЁё_]*')) {
        [void]$identifiers.Add($m.Value)
    }

    $text = Get-FinalQuerySegment -Query $Query
    $depth = Get-DepthMap -Text $text

    # Границы списка выборки: от ВЫБРАТЬ до ближайшего ИЗ на нулевой глубине.
    $selectStart = -1
    $selectEnd = -1
    $i = 0
    while ($i -lt $text.Length) {
        if ((Test-WordChar -Character $text[$i]) -and (($i -eq 0) -or (-not (Test-WordChar -Character $text[$i - 1])))) {
            $j = $i
            while ($j -lt $text.Length -and (Test-WordChar -Character $text[$j])) { $j++ }
            $word = $text.Substring($i, $j - $i)
            if ($depth[$i] -eq 0) {
                if ($word -match '^ВЫБРАТЬ$' -and $selectStart -lt 0) {
                    $selectStart = $j
                }
                elseif ($word -match '^ИЗ$' -and $selectStart -ge 0) {
                    $selectEnd = $i
                    break
                }
            }
            $i = $j
        }
        else { $i++ }
    }

    if ($selectStart -lt 0) { return [pscustomobject]@{ Aliases = $aliases; Identifiers = $identifiers } }
    if ($selectEnd -lt 0) { $selectEnd = $text.Length }

    # Разбиение списка по запятым нулевой глубины.
    $items = New-Object System.Collections.Generic.List[string]
    $itemStart = $selectStart
    for ($k = $selectStart; $k -lt $selectEnd; $k++) {
        if ($text[$k] -eq ',' -and $depth[$k] -eq 0) {
            $items.Add($text.Substring($itemStart, $k - $itemStart))
            $itemStart = $k + 1
        }
    }
    $items.Add($text.Substring($itemStart, $selectEnd - $itemStart))

    foreach ($item in $items) {
        $item = $item.Trim()
        if ($item -eq '') { continue }
        $item = [regex]::Replace($item, '^(?:РАЗЛИЧНЫЕ|ПЕРВЫЕ\s+\d+)\s+', '', 'IgnoreCase')

        $itemDepth = Get-DepthMap -Text $item
        $alias = $null
        $m = 0
        while ($m -lt $item.Length) {
            if ((Test-WordChar -Character $item[$m]) -and (($m -eq 0) -or (-not (Test-WordChar -Character $item[$m - 1])))) {
                $n = $m
                while ($n -lt $item.Length -and (Test-WordChar -Character $item[$n])) { $n++ }
                $word = $item.Substring($m, $n - $m)
                if ($itemDepth[$m] -eq 0 -and $word -match '^КАК$') {
                    $rest = $item.Substring($n).Trim()
                    $am = [regex]::Match($rest, '^[0-9A-Za-zА-Яа-яЁё_][0-9A-Za-zА-Яа-яЁё_]*')
                    if ($am.Success) { $alias = $am.Value }
                    break
                }
                $m = $n
            }
            else { $m++ }
        }

        if ($null -ne $alias -and $alias -ne '') {
            [void]$aliases.Add($alias)
            continue
        }

        # Неявный псевдоним — только для простого пути из идентификаторов.
        if ($item -match '^[0-9A-Za-zА-Яа-яЁё_][0-9A-Za-zА-Яа-яЁё_]*(\.[0-9A-Za-zА-Яа-яЁё_]+)+$') {
            $last = $item.Substring($item.LastIndexOf('.') + 1)
            [void]$aliases.Add($last)
        }
    }

    return [pscustomobject]@{ Aliases = $aliases; Identifiers = $identifiers }
}

# ---------------------------------------------------------------------------
# Проверка BOM
# ---------------------------------------------------------------------------

function Get-BomExpectation {
    param([string]$FilePath)
    $name = [System.IO.Path]::GetFileName($FilePath)
    # Form.xml и модули .bsl — без BOM; файлы метаданных и макетов — с BOM.
    if ($name -eq 'Form.xml') { return $false }
    if ($name -like '*.bsl') { return $false }
    if ($name -like '*.xml') { return $true }
    return $null
}

function Test-BomForFile {
    param([string]$FilePath, [string]$Text)

    if ($NoBomCheck) { return }

    $expected = Get-BomExpectation -FilePath $FilePath
    if ($null -eq $expected) { return }

    $bytes = [System.IO.File]::ReadAllBytes($FilePath)
    $hasBom = ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF)

    if ($expected -and -not $hasBom) {
        Add-Finding -Severity Error -Code 'DCS009' -File $FilePath -Line 1 `
            -Message 'у файла метаданных или макета нет BOM (ожидается UTF-8 с BOM). Внимание: отсутствие BOM само по себе отказ XDTO не вызывает — это отдельный дефект кодировки.'
    }
    elseif (-not $expected -and $hasBom) {
        Add-Finding -Severity Error -Code 'DCS009' -File $FilePath -Line 1 `
            -Message "у файла этого типа BOM быть не должно ($([System.IO.Path]::GetFileName($FilePath)))"
    }
}

# ---------------------------------------------------------------------------
# Проверки на сыром тексте (экранирование)
# ---------------------------------------------------------------------------

function Test-Escaping {
    param([string]$FilePath, [string]$Text, [int[]]$LineMap)

    # Содержимое CDATA и комментариев исключается: там «голый» & допустим.
    $clean = [regex]::Replace($Text, '<!\[CDATA\[.*?\]\]>', '', 'Singleline')
    $clean = [regex]::Replace($clean, '<!--.*?-->', '', 'Singleline')

    foreach ($m in [regex]::Matches($clean, '&amp;amp;')) {
        Add-Finding -Severity Error -Code 'DCS007' -File $FilePath `
            -Line (Get-LineFromOffset -LineMap $LineMap -Offset $m.Index) `
            -Message 'двойное экранирование &amp;amp; — параметр запроса не распознаётся; должно быть &amp;'
    }

    foreach ($m in [regex]::Matches($clean, '&(?!(?:amp|lt|gt|quot|apos|#[0-9]+|#x[0-9a-fA-F]+);)')) {
        Add-Finding -Severity Error -Code 'DCS008' -File $FilePath `
            -Line (Get-LineFromOffset -LineMap $LineMap -Offset $m.Index) `
            -Message '«голый» & — должен быть экранирован как &amp;'
    }
}

# ---------------------------------------------------------------------------
# Проверки по разобранному DOM
# ---------------------------------------------------------------------------

function Select-SchemaNodes {
    param([System.Xml.XmlDocument]$Document, [string]$LocalName)
    return $Document.SelectNodes("/*[local-name()='DataCompositionSchema']/*[local-name()='$LocalName' and namespace-uri()='$NS_SCHEMA']")
}

function Get-LocalChildren {
    param([System.Xml.XmlNode]$Node)
    $result = New-Object System.Collections.Generic.List[System.Xml.XmlNode]
    foreach ($child in $Node.ChildNodes) {
        if ($child.NodeType -eq [System.Xml.XmlNodeType]::Element) { $result.Add($child) }
    }
    return $result
}

function Get-ChildText {
    param([System.Xml.XmlNode]$Node, [string]$LocalName)
    foreach ($child in $Node.ChildNodes) {
        if ($child.NodeType -eq [System.Xml.XmlNodeType]::Element -and $child.LocalName -eq $LocalName) {
            return $child.InnerText
        }
    }
    return $null
}

function Test-Parameters {
    param([System.Xml.XmlDocument]$Document, [string]$FilePath, [string]$Text, [int[]]$LineMap)

    foreach ($param in (Select-SchemaNodes -Document $Document -LocalName 'parameter')) {

        $name = Get-ChildText -Node $param -LocalName 'name'
        $label = if ([string]::IsNullOrEmpty($name)) { '(без имени)' } else { $name }

        # DCS005 — use.
        foreach ($child in $param.ChildNodes) {
            if ($child.NodeType -eq [System.Xml.XmlNodeType]::Element -and $child.LocalName -eq 'use') {
                $value = $child.InnerText.Trim()
                if ($value -notin @('Always', 'Auto')) {
                    Add-Finding -Severity Error -Code 'DCS005' -File $FilePath `
                        -Line (Get-LineOfValue -Text $Text -LineMap $LineMap -Value $value) `
                        -Message "parameter ""$label"": use = ""$value"" — допустимы только Always и Auto. Для «обязательного» используйте denyIncompleteValues, для «скрытого» — useRestriction=true, для «недоступного как поле» — availableAsField=false"
                }
            }
        }

        # DCS006 — порядок дочерних элементов.
        $lastIndex = -1
        $lastName = ''
        foreach ($child in (Get-LocalChildren -Node $param)) {
            $idx = [array]::IndexOf($PARAMETER_ORDER, $child.LocalName)
            if ($idx -lt 0) {
                Add-Finding -Severity Warning -Code 'DCS010' -File $FilePath `
                    -Line (Get-LineOfElement -Text $Text -LineMap $LineMap -Node $child) `
                    -Message "parameter ""$label"": неизвестный дочерний элемент <$($child.LocalName)> — XDTO может его отвергнуть"
                continue
            }
            if ($idx -lt $lastIndex) {
                Add-Finding -Severity Error -Code 'DCS006' -File $FilePath `
                    -Line (Get-LineOfElement -Text $Text -LineMap $LineMap -Node $child) `
                    -Message "parameter ""$label"": <$($child.LocalName)> стоит после <$lastName>, а по xs:sequence должен идти раньше — отсюда «Ошибка преобразования данных XDTO»"
                continue
            }
            $lastIndex = $idx
            $lastName = $child.LocalName
        }
    }
}

function Test-DataSetFields {
    param(
        [System.Xml.XmlDocument]$Document,
        [string]$FilePath,
        [string]$Text,
        [int[]]$LineMap,
        [System.Collections.Generic.HashSet[string]]$Blacklist,
        [System.Collections.Generic.HashSet[string]]$KnownFields
    )

    $dataSets = Select-SchemaNodes -Document $Document -LocalName 'dataSet'

    foreach ($dataSet in $dataSets) {
        $setName = Get-ChildText -Node $dataSet -LocalName 'name'
        if ([string]::IsNullOrEmpty($setName)) { $setName = '(без имени)' }

        $queryText = Get-ChildText -Node $dataSet -LocalName 'query'
        $names = $null
        if ($null -ne $queryText) {
            $names = Get-QueryNames -Query $queryText
        }

        foreach ($field in (Get-LocalChildren -Node $dataSet)) {
            if ($field.LocalName -ne 'field') { continue }

            $type = $field.GetAttribute('type', $NS_XSI)
            $dataPath = Get-ChildText -Node $field -LocalName 'dataPath'
            $fieldName = Get-ChildText -Node $field -LocalName 'field'

            # DCS001 применяется только к полям данных: у папок полей <field> нет по формату.
            $isDataField = ($type -eq 'DataSetFieldField') -or ($null -ne $fieldName)
            if (-not $isDataField) {
                if ($null -ne $dataPath -and $dataPath.Trim() -ne '') { [void]$KnownFields.Add($dataPath.Trim()) }
                continue
            }

            if ([string]::IsNullOrEmpty($dataPath) -or $dataPath.Trim() -eq '') {
                Add-Finding -Severity Error -Code 'DCS001' -File $FilePath `
                    -Line (Get-LineOfValue -Text $Text -LineMap $LineMap -Value $fieldName) `
                    -Message "набор ""$setName"": пустой dataPath — платформа примет файл молча, отчёт сформируется пустым"
            }
            if ([string]::IsNullOrEmpty($fieldName) -or $fieldName.Trim() -eq '') {
                Add-Finding -Severity Error -Code 'DCS001' -File $FilePath `
                    -Line (Get-LineOfValue -Text $Text -LineMap $LineMap -Value $dataPath) `
                    -Message "набор ""$setName"": пустой field — платформа примет файл молча, отчёт сформируется пустым"
            }
            if (-not [string]::IsNullOrEmpty($dataPath) -and -not [string]::IsNullOrEmpty($fieldName) -and
                $dataPath.Trim() -ne $fieldName.Trim()) {
                $severity = if ($AllowDataPathFieldMismatch) { 'Warning' } else { 'Error' }
                Add-Finding -Severity $severity -Code 'DCS001' -File $FilePath `
                    -Line (Get-LineOfValue -Text $Text -LineMap $LineMap -Value $dataPath) `
                    -Message "набор ""$setName"": dataPath ""$($dataPath.Trim())"" и field ""$($fieldName.Trim())"" не совпадают"
            }

            if (-not [string]::IsNullOrEmpty($dataPath)) {
                $dp = $dataPath.Trim()
                [void]$KnownFields.Add($dp)
                $dot = $dp.IndexOf('.')
                if ($dot -gt 0) { [void]$KnownFields.Add($dp.Substring(0, $dot)) }
            }

            # DCS002 — поле против чёрного списка.
            foreach ($candidate in @($dataPath, $fieldName)) {
                $candidate = if ($null -eq $candidate) { '' } else { $candidate.Trim() }
                if ($candidate -eq '') { continue }
                $base = $candidate
                $dot = $base.IndexOf('.')
                if ($dot -gt 0) { $base = $base.Substring(0, $dot) }
                if ($Blacklist.Contains($base) -or $Blacklist.Contains($candidate)) {
                    Add-Finding -Severity Error -Code 'DCS002' -File $FilePath `
                        -Line (Get-LineOfValue -Text $Text -LineMap $LineMap -Value $candidate) `
                        -Message "набор ""$setName"": ""$candidate"" совпадает с именем вида метаданных — переименуйте псевдоним"
                }
            }

            # DCS003 — поле против псевдонимов выборки запроса.
            if ($SkipQueryAliasCheck -or $null -eq $names) { continue }
            if ([string]::IsNullOrEmpty($fieldName)) { continue }
            $fn = $fieldName.Trim()
            if ($IgnoreField -contains $fn) { continue }
            if ($names.Aliases.Contains($fn)) { continue }

            if ($names.Identifiers.Contains($fn)) {
                Add-Finding -Severity Warning -Code 'DCS003' -File $FilePath `
                    -Line (Get-LineOfValue -Text $Text -LineMap $LineMap -Value $fn) `
                    -Message "набор ""$setName"": ""$fn"" встречается в запросе, но не как псевдоним выборки (пакетный запрос, авторазметка {}?) — проверьте вручную"
            }
            else {
                Add-Finding -Severity Error -Code 'DCS003' -File $FilePath `
                    -Line (Get-LineOfValue -Text $Text -LineMap $LineMap -Value $fn) `
                    -Message "набор ""$setName"": поля ""$fn"" нет среди псевдонимов выборки запроса"
            }
        }
    }
}

function Test-DataSources {
    param(
        [System.Xml.XmlDocument]$Document,
        [string]$FilePath,
        [string]$Text,
        [int[]]$LineMap,
        [System.Collections.Generic.HashSet[string]]$Blacklist
    )

    foreach ($tag in @('dataSource', 'dataSet')) {
        foreach ($node in (Select-SchemaNodes -Document $Document -LocalName $tag)) {
            $name = Get-ChildText -Node $node -LocalName 'name'
            if ([string]::IsNullOrEmpty($name)) { continue }
            $name = $name.Trim()
            if ($Blacklist.Contains($name)) {
                Add-Finding -Severity Error -Code 'DCS002' -File $FilePath `
                    -Line (Get-LineOfValue -Text $Text -LineMap $LineMap -Value $name) `
                    -Message "$tag ""$name"": имя совпадает с именем вида метаданных — переименуйте"
            }
        }
    }
}

function Test-FieldReferences {
    param(
        [System.Xml.XmlDocument]$Document,
        [string]$FilePath,
        [string]$Text,
        [int[]]$LineMap,
        [System.Collections.Generic.HashSet[string]]$KnownFields
    )

    $nodes = $Document.SelectNodes("//*[local-name()='field' and namespace-uri()='$NS_SETTINGS']")
    foreach ($node in $nodes) {
        $value = $node.InnerText
        if ([string]::IsNullOrEmpty($value)) { continue }
        $value = $value.Trim()
        if ($value -eq '') { continue }
        if ($IgnoreFieldReference -contains $value) { continue }

        $base = $value
        $dot = $base.IndexOf('.')
        if ($dot -gt 0) { $base = $base.Substring(0, $dot) }

        if ($KnownFields.Contains($value) -or $KnownFields.Contains($base)) { continue }

        Add-Finding -Severity Error -Code 'DCS004' -File $FilePath `
            -Line (Get-LineOfValue -Text $Text -LineMap $LineMap -Value $value) `
            -Message "dcsset:field ""$value"" ссылается на поле, которого нет ни в одном наборе данных"
    }
}

# ---------------------------------------------------------------------------
# Чёрный список
# ---------------------------------------------------------------------------

function New-Blacklist {
    param([string]$ConfigRoot, [string[]]$Extra)

    $set = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($name in $METADATA_KEYWORDS) { [void]$set.Add($name) }
    foreach ($name in $Extra) { if (-not [string]::IsNullOrWhiteSpace($name)) { [void]$set.Add($name.Trim()) } }

    if (-not [string]::IsNullOrEmpty($ConfigRoot)) {
        if (-not (Test-Path -LiteralPath $ConfigRoot -PathType Container)) {
            Write-Error "ConfigRoot не найден или не каталог: $ConfigRoot"
            exit 2
        }
        $root = (Resolve-Path -LiteralPath $ConfigRoot).Path
        # Имена объектов метаданных: <Вид>/<Имя>.xml на верхнем уровне выгрузки.
        foreach ($kindDir in (Get-ChildItem -LiteralPath $root -Directory -ErrorAction SilentlyContinue)) {
            foreach ($file in (Get-ChildItem -LiteralPath $kindDir.FullName -Filter '*.xml' -File -ErrorAction SilentlyContinue)) {
                [void]$set.Add([System.IO.Path]::GetFileNameWithoutExtension($file.Name))
            }
        }
    }

    return $set
}

# ---------------------------------------------------------------------------
# Основной проход
# ---------------------------------------------------------------------------

if (-not (Test-Path -LiteralPath $Path)) {
    Write-Error "Путь не найден: $Path"
    exit 2
}

$resolved = (Resolve-Path -LiteralPath $Path).Path
$files = @()
if (Test-Path -LiteralPath $resolved -PathType Container) {
    $files = @(Get-ChildItem -LiteralPath $resolved -Recurse -File -ErrorAction SilentlyContinue |
        Where-Object { $_.Extension -in @('.xml', '.bsl') } |
        Sort-Object FullName)
}
else {
    $files = @(Get-Item -LiteralPath $resolved)
}

if ($files.Count -eq 0) {
    Write-Error "Не найдено ни одного *.xml или *.bsl в: $resolved"
    exit 2
}

$blacklist = New-Blacklist -ConfigRoot $ConfigRoot -Extra $ExtraBlacklist

foreach ($file in $files) {
    $script:CheckedFiles++

    $rawText = [System.IO.File]::ReadAllText($file.FullName, [System.Text.Encoding]::UTF8)
    $lineMap = New-LineMap -Text $rawText

    Test-BomForFile -FilePath $file.FullName -Text $rawText

    if ($file.Extension -ne '.xml') { continue }

    # Файл опознаётся как схема компоновки по содержимому: проверки экранирования
    # должны идти ДО разбора. «Голый» & делает XML неразбираемым, поэтому после
    # успешного разбора DCS008 сработать уже не может — а он и есть объяснение
    # отказа «Ошибка преобразования данных XDTO».
    $looksLikeDcs = $rawText.Contains('DataCompositionSchema')
    if ($looksLikeDcs) {
        Test-Escaping -FilePath $file.FullName -Text $rawText -LineMap $lineMap
    }

    $document = New-Object System.Xml.XmlDocument
    $document.PreserveWhitespace = $true
    try {
        $document.LoadXml($rawText)
    }
    catch {
        $line = Get-ExceptionLine -Exception $_.Exception
        Add-Finding -Severity Error -Code 'DCS000' -File $file.FullName -Line $line `
            -Message "XML не разбирается: $($_.Exception.Message)"
        continue
    }

    $root = $document.DocumentElement
    if ($null -eq $root -or $root.LocalName -ne 'DataCompositionSchema') {
        continue
    }

    $knownFields = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)

    Test-DataSetFields -Document $document -FilePath $file.FullName -Text $rawText -LineMap $lineMap `
        -Blacklist $blacklist -KnownFields $knownFields

    # Вычисляемые и итоговые поля тоже считаются известными: на них ссылаются настройки.
    foreach ($tag in @('calculatedField', 'totalField')) {
        foreach ($node in (Select-SchemaNodes -Document $document -LocalName $tag)) {
            $dp = Get-ChildText -Node $node -LocalName 'dataPath'
            if (-not [string]::IsNullOrEmpty($dp)) {
                [void]$knownFields.Add($dp.Trim())
                $dot = $dp.Trim().IndexOf('.')
                if ($dot -gt 0) { [void]$knownFields.Add($dp.Trim().Substring(0, $dot)) }
            }
        }
    }

    Test-Parameters -Document $document -FilePath $file.FullName -Text $rawText -LineMap $lineMap

    Test-DataSources -Document $document -FilePath $file.FullName -Text $rawText -LineMap $lineMap -Blacklist $blacklist

    Test-FieldReferences -Document $document -FilePath $file.FullName -Text $rawText -LineMap $lineMap -KnownFields $knownFields
}

# ---------------------------------------------------------------------------
# Вывод
# ---------------------------------------------------------------------------

$errors = @($script:Findings | Where-Object { $_.Severity -eq 'Error' })
$warnings = @($script:Findings | Where-Object { $_.Severity -eq 'Warning' })

$payload = [pscustomobject]@{
    checkedFiles = $script:CheckedFiles
    errorCount   = $errors.Count
    warningCount = $warnings.Count
    findings     = @($script:Findings | Sort-Object Severity, File, Line)
}

if (-not [string]::IsNullOrEmpty($JsonPath)) {
    $jsonText = $payload | ConvertTo-Json -Depth 5
    [System.IO.File]::WriteAllText($JsonPath, $jsonText, (New-Object System.Text.UTF8Encoding($false)))
}

if ($Json) {
    $payload | ConvertTo-Json -Depth 5
    if ($errors.Count -gt 0) { exit 1 } else { exit 0 }
}

if ($script:Findings.Count -eq 0) {
    Write-Host "OK: проверено файлов — $($script:CheckedFiles), замечаний нет"
    exit 0
}

foreach ($finding in ($script:Findings | Sort-Object File, Line, Code)) {
    $mark = if ($finding.Severity -eq 'Error') { 'ОШИБКА ' } else { 'предупр' }
    $where = if ($finding.Line -gt 0) { "строка $($finding.Line)" } else { 'строка ?' }
    $short = Split-Path -Leaf $finding.File
    Write-Host ("  {0}  {1}  {2}:{3}  {4}" -f $mark, $finding.Code, $short, $where, $finding.Message)
}

Write-Host ''
Write-Host "Проверено файлов: $($script:CheckedFiles); ошибок: $($errors.Count); предупреждений: $($warnings.Count)"

if ($errors.Count -gt 0) { exit 1 }
exit 0
