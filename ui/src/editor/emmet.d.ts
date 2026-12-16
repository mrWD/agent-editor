/**
 * The part of the Emmet library the editor uses. The library ships its types, but names them in
 * a way the settings of TypeScript in this project do not follow, so what is used is said here.
 */
declare module 'emmet' {
  type Kind = 'markup' | 'stylesheet';
  type Config = {
    type?: Kind;
    syntax?: string;
    options?: Record<string, unknown> & {
      /** Writes a gap of the expansion: its number, and the words it is filled with at first. */
      'output.field'?: (index: number, placeholder: string) => string;
    };
  };

  /** What an abbreviation expands to. Throws for what is no abbreviation. */
  export default function expand(abbreviation: string, config?: Config): string;

  /** The abbreviation that ends at a place of a line, and where it stands in the line. */
  export function extract(
    line: string,
    pos?: number,
    options?: { type?: Kind; lookAhead?: boolean; prefix?: string },
  ): { abbreviation: string; location: number; start: number; end: number } | undefined;

  /** The settings an abbreviation is expanded with, among them the abbreviations Emmet knows by name. */
  export function resolveConfig(config: Config): { snippets: Record<string, string> };
}
