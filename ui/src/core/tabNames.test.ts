import { describe, expect, it } from 'vitest';
import { foldersToName } from './tabNames';

describe('what a tab says besides the name of its file', () => {
  it('names no folder while every open file has a name of its own', () => {
    expect(foldersToName(['main.py', 'app/schemas.py'])).toEqual({ 'main.py': null, 'app/schemas.py': null });
    expect(foldersToName([])).toEqual({});
  });

  it('names the folder of files that share a name, and only of those', () => {
    expect(foldersToName(['main.py', 'app/api/v1/wallets.py', 'app/service/wallets.py'])).toEqual({
      'main.py': null,
      'app/api/v1/wallets.py': 'v1/',
      'app/service/wallets.py': 'service/',
    });
  });

  it('names as many folders as it takes to tell the files apart', () => {
    expect(foldersToName(['web/src/api/index.ts', 'admin/src/api/index.ts', 'web/src/ui/index.ts'])).toEqual({
      'web/src/api/index.ts': 'web/src/api/',
      'admin/src/api/index.ts': 'admin/src/api/',
      'web/src/ui/index.ts': 'web/src/ui/',
    });
    expect(foldersToName(['a/x/lib/util.ts', 'b/y/lib/util.ts'])).toEqual({
      'a/x/lib/util.ts': 'x/lib/',
      'b/y/lib/util.ts': 'y/lib/',
    });
  });

  it('says of a file at the top that it is in no folder', () => {
    expect(foldersToName(['README.md', 'docs/README.md'])).toEqual({ 'README.md': './', 'docs/README.md': 'docs/' });
  });
});
