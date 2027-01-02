import type * as Monaco from 'monaco-editor'

type MonarchLanguage = Monaco.languages.IMonarchLanguage

// Monaco's Batch grammar only knows `rem` without an `@`, so `@rem` and `::` comments are read as commands.
function withAllComments(language: MonarchLanguage): MonarchLanguage {
  return {
    ...language,
    tokenizer: {
      ...language.tokenizer,
      root: [[/^\s*(?:@?rem(?=[\s/]|$)|::).*/, 'comment'], ...language.tokenizer.root]
    }
  }
}

export function registerBatchLanguage(monaco: {
  languages: Pick<typeof Monaco.languages, 'registerTokensProviderFactory'>
}): void {
  // A later factory replaces the one Monaco's own Batch contribution registered.
  monaco.languages.registerTokensProviderFactory('bat', {
    create: async () => {
      const { language } = await import('monaco-editor/esm/vs/basic-languages/bat/bat.js')
      return withAllComments(language)
    }
  })
}
