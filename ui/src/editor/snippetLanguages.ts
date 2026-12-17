/**
 * The languages a snippet can be for, by the names VS Code gives them: a file
 * of snippets says `"scope": "python,typescript"` in those names, and the
 * snippets written in Settings are kept under them too, so one list serves
 * both.
 *
 * A file belongs to one of them by its name, and may count as a second one:
 * a file of TSX is `typescriptreact` and is offered what is written for
 * `typescript` as well, since everything of TypeScript can be written there.
 */

type Known = {
  id: string;
  /** How it is called in Settings. Left out for one that is not chosen there by itself. */
  name?: string;
  endings: string[];
  /** Whole file names, in small letters. A name that starts with one of them and a dot counts too. */
  files?: string[];
  /** The language whose snippets are offered in it as well. */
  also?: string;
};

const KNOWN: Known[] = [
  { id: 'javascript', name: 'JavaScript', endings: ['js', 'mjs', 'cjs'] },
  { id: 'javascriptreact', endings: ['jsx'], also: 'javascript' },
  { id: 'typescript', name: 'TypeScript', endings: ['ts', 'mts', 'cts'] },
  { id: 'typescriptreact', endings: ['tsx'], also: 'typescript' },
  { id: 'python', name: 'Python', endings: ['py', 'pyi'] },
  { id: 'html', name: 'HTML', endings: ['html', 'htm'] },
  { id: 'vue', name: 'Vue', endings: ['vue'] },
  { id: 'svelte', name: 'Svelte', endings: ['svelte'] },
  { id: 'jinja', name: 'Jinja and Django templates', endings: ['jinja', 'jinja2', 'j2', 'djhtml'] },
  { id: 'erb', name: 'ERB', endings: ['erb'] },
  { id: 'css', name: 'CSS', endings: ['css'] },
  { id: 'scss', name: 'SCSS', endings: ['scss'] },
  { id: 'less', name: 'Less', endings: ['less'] },
  { id: 'json', name: 'JSON', endings: ['json'] },
  { id: 'jsonc', endings: ['jsonc'], also: 'json' },
  { id: 'yaml', name: 'YAML', endings: ['yaml', 'yml'] },
  { id: 'toml', name: 'TOML', endings: ['toml'] },
  { id: 'markdown', name: 'Markdown', endings: ['md', 'markdown'] },
  { id: 'mdx', endings: ['mdx'], also: 'markdown' },
  { id: 'rust', name: 'Rust', endings: ['rs'] },
  { id: 'go', name: 'Go', endings: ['go'] },
  { id: 'java', name: 'Java', endings: ['java'] },
  { id: 'kotlin', name: 'Kotlin', endings: ['kt', 'kts'] },
  { id: 'swift', name: 'Swift', endings: ['swift'] },
  { id: 'c', name: 'C', endings: ['c', 'h'] },
  { id: 'cpp', name: 'C++', endings: ['cpp', 'cc', 'hpp'] },
  { id: 'csharp', name: 'C#', endings: ['cs'] },
  { id: 'php', name: 'PHP', endings: ['php'] },
  { id: 'ruby', name: 'Ruby', endings: ['rb'] },
  { id: 'lua', name: 'Lua', endings: ['lua'] },
  { id: 'sql', name: 'SQL', endings: ['sql'] },
  { id: 'xml', name: 'XML', endings: ['xml', 'svg', 'plist'] },
  { id: 'shellscript', name: 'Shell', endings: ['sh', 'bash', 'zsh'], files: ['.zshrc', '.bashrc'] },
  { id: 'dockerfile', name: 'Dockerfile', endings: ['dockerfile'], files: ['dockerfile'] },
  { id: 'makefile', name: 'Makefile', endings: ['mk'], files: ['makefile'] },
  { id: 'ini', name: 'INI', endings: ['ini'] },
  { id: 'properties', endings: ['properties', 'env'], files: ['.env'] },
  { id: 'plaintext', name: 'Plain text', endings: ['txt'] },
];

/** The languages that can be chosen for a snippet in Settings, as they are called there. */
export const SNIPPET_LANGUAGES: { id: string; name: string }[] = KNOWN.filter((one) => one.name !== undefined)
  .map((one) => ({ id: one.id, name: one.name! }))
  .sort((a, b) => a.name.localeCompare(b.name));

/** How a language is called in Settings. One that is not in the list is called by the name it was given. */
export function languageName(id: string): string {
  return KNOWN.find((one) => one.id === id)?.name ?? id;
}

/**
 * The languages a file is offered the snippets of, judged by its name: its own first. Empty for a
 * file whose name says nothing; such a file is offered the snippets that are for every language
 * only where it is not plain text.
 */
export function snippetLanguagesOf(path: string): string[] {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  const dot = name.lastIndexOf('.');
  const ending = dot >= 0 ? name.slice(dot + 1) : '';
  const known =
    KNOWN.find((one) => one.files?.some((file) => name === file || name.startsWith(`${file}.`))) ??
    KNOWN.find((one) => ending !== '' && one.endings.includes(ending));
  if (!known) return [];
  return known.also ? [known.id, known.also] : [known.id];
}
