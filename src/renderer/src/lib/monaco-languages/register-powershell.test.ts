import type * as Monaco from 'monaco-editor'
import { compile } from 'monaco-editor/esm/vs/editor/standalone/common/monarch/monarchCompile.js'
import { MonarchTokenizer } from 'monaco-editor/esm/vs/editor/standalone/common/monarch/monarchLexer.js'
import { expect, it } from 'vitest'
import { registerPowerShellLanguage } from './register-powershell'

// A quote read on the wrong side swaps strings and code for the lines below it.
it('closes a PowerShell string where PowerShell does', async () => {
  let factory: Monaco.languages.TokensProviderFactory | undefined
  registerPowerShellLanguage({
    languages: {
      registerTokensProviderFactory: (_id, value) => {
        factory = value
        return { dispose() {} }
      }
    }
  })
  const grammar = compile('powershell', await factory!.create())
  const tokenizer = new MonarchTokenizer({}, {}, 'powershell', grammar, {
    getValue: () => 20_000,
    onDidChangeConfiguration: () => ({ dispose() {} })
  })
  const script = [
    "Invoke-Sql 'SELECT name",
    '  FROM "users" # all',
    "' -Timeout 30",
    "$dir = 'C:`'",
    '$text = "Hi $name,',
    `  $($names -replace "'", "''") it's`,
    '" + $end',
    'cmd /c `"dir`"',
    '$code = @"',
    '$(@"',
    '"@)',
    '"@ + $end'
  ]
  let state = tokenizer.getInitialState()
  const read = script.map((line) => {
    const { tokens, endState } = tokenizer.tokenize(line, true, state)
    state = endState
    const kinds = tokens.flatMap(({ type }) => type.replace('.ps1', '') || [])
    return `${line.trim()} => ${kinds.join(' ')}`
  })
  expect(read).toEqual([
    "Invoke-Sql 'SELECT name => string",
    'FROM "users" # all => string',
    "' -Timeout 30 => string delimiter number",
    "$dir = 'C:`' => variable delimiter string",
    '$text = "Hi $name, => variable delimiter string variable string',
    `$($names -replace "'", "''") it's => string variable delimiter string delimiter string delimiter.parenthesis string`,
    '" + $end => string delimiter variable',
    'cmd /c `"dir`" => delimiter',
    '$code = @" => variable delimiter string',
    '$(@" => variable string',
    '"@) => string delimiter.parenthesis',
    '"@ + $end => string delimiter variable'
  ])
})
