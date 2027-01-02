import type * as Monaco from 'monaco-editor'
import { compile } from 'monaco-editor/esm/vs/editor/standalone/common/monarch/monarchCompile.js'
import { MonarchTokenizer } from 'monaco-editor/esm/vs/editor/standalone/common/monarch/monarchLexer.js'
import { expect, it } from 'vitest'
import { registerBatchLanguage } from './register-batch'

// The parser must skip a whole comment: words, quotes and brackets in it are not code.
it('reads rem, @rem and :: lines of a Batch file as comments', async () => {
  let factory: Monaco.languages.TokensProviderFactory | undefined
  registerBatchLanguage({
    languages: {
      registerTokensProviderFactory: (_id, value) => {
        factory = value
        return { dispose() {} }
      }
    }
  })
  const grammar = compile('bat', await factory!.create())
  const tokenizer = new MonarchTokenizer({}, {}, 'bat', grammar, {
    getValue: () => 20_000,
    onDidChangeConfiguration: () => ({ dispose() {} })
  })
  const batch = [
    'rem Set the path if it is not defined',
    '@REM Execute Gradle',
    '@rem',
    ":: Don't start (yet) for %USER%",
    '  ::::::',
    ':end',
    '@remove %1',
    'set remote=1'
  ]
  let state = tokenizer.getInitialState()
  const read = batch.map((line) => {
    const { tokens, endState } = tokenizer.tokenize(line, true, state)
    state = endState
    const kinds = tokens.flatMap(({ type }) => type.replace('.bat', '') || [])
    return `${line.trim()} => ${kinds.join(' ')}`
  })
  expect(read).toEqual([
    'rem Set the path if it is not defined => comment',
    '@REM Execute Gradle => comment',
    '@rem => comment',
    ":: Don't start (yet) for %USER% => comment",
    ':::::: => comment',
    ':end => metatag',
    '@remove %1 => number',
    'set remote=1 => keyword.set delimiter number'
  ])
})
