import type * as Monaco from 'monaco-editor'

type MonarchLanguage = Monaco.languages.IMonarchLanguage
type MonarchRule = Monaco.languages.IMonarchLanguageRule

// Monaco ends a string with its line, so the closing quote of a longer one opens a new string.
function withMultilineStrings(language: MonarchLanguage): MonarchLanguage {
  const { root: stockRoot, herestring } = language.tokenizer
  const root: MonarchRule[] = [
    // An escaped quote doesn't open a string.
    [/`./, ''],
    // PowerShell takes typographic quotes too.
    [/['‘’‚‛]/, 'string', '@singleQuoted'],
    [/["“”„]/, 'string', '@doubleQuoted'],
    ...stockRoot
  ]
  const subexpression = { token: 'variable', next: '@subexpression' }
  return {
    ...language,
    tokenizer: {
      ...language.tokenizer,
      root,
      // A backtick is literal here.
      singleQuoted: [
        [/[^'‘’‚‛]+/, 'string'],
        [/./, 'string', '@pop']
      ],
      doubleQuoted: [
        [/[^"“”„`$]+/, 'string'],
        [/@escapes/, 'string.escape'],
        [/`./, 'string.escape.invalid'],
        [/["“”„]/, 'string', '@pop'],
        [/\$\(/, subexpression],
        [/\$\w+/, 'variable'],
        [/./, 'string']
      ],
      // The code in `$(...)` can have quotes of its own.
      subexpression: [[/\(/, '@brackets', '@subexpression'], [/\)/, '@brackets', '@pop'], ...root],
      herestring: [
        [/\$\(/, { cases: { '$S2=="': subexpression, '@default': 'string' } }],
        ...herestring
      ]
    }
  }
}

export function registerPowerShellLanguage(monaco: {
  languages: Pick<typeof Monaco.languages, 'registerTokensProviderFactory'>
}): void {
  // A later factory replaces the one Monaco's own PowerShell contribution registered.
  monaco.languages.registerTokensProviderFactory('powershell', {
    create: async () => {
      const { language } =
        await import('monaco-editor/esm/vs/basic-languages/powershell/powershell.js')
      return withMultilineStrings(language)
    }
  })
}
