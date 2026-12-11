import { describe, expect, it } from 'vitest';
import { importedNames, importLine, importPlace, modulesToOffer } from './pythonImports';

const put = (text: string, module: string) => {
  const place = importPlace(text);
  return text.slice(0, place) + importLine(text, place, module) + text.slice(place);
};

describe('what a file imports already', () => {
  it('names bound by plain imports, by "from" imports and by "as"', () => {
    const text = [
      'import os, sys',
      'import numpy as np',
      'import app.database',
      'from fastapi import APIRouter, Depends as Needs  # note',
      'from typing import (',
      '    Generator,',
      '    Optional,',
      ')',
      '    import json',
      'from x import *',
    ].join('\n');
    expect([...importedNames(text)].sort()).toEqual(
      ['APIRouter', 'Generator', 'Needs', 'Optional', 'app', 'json', 'np', 'os', 'sys'].sort(),
    );
  });

  it('a file without imports binds nothing', () => {
    expect(importedNames('x = 1\n# import os\n').size).toBe(0);
  });
});

describe('where a new import goes', () => {
  it('under the last import at the head of the file', () => {
    expect(put('import os\nfrom app import db\n\n\n@pytest\ndef client():\n    pass\n', 'pytest')).toBe(
      'import os\nfrom app import db\nimport pytest\n\n\n@pytest\ndef client():\n    pass\n',
    );
  });

  it('under an import that runs over several lines', () => {
    expect(put('from typing import (\n    Generator,\n)\nx = 1\n', 'os')).toBe(
      'from typing import (\n    Generator,\n)\nimport os\nx = 1\n',
    );
  });

  it('at the very top of a file that has nothing to keep first', () => {
    expect(put('@pytest.fixture()\ndef client():\n    pass\n', 'pytest')).toBe(
      'import pytest\n@pytest.fixture()\ndef client():\n    pass\n',
    );
    expect(put('', 'os')).toBe('import os\n');
  });

  it('under the line of the interpreter, the comments at the top and the text that describes the module', () => {
    expect(put('#!/usr/bin/env python3\n# coding: utf-8\n"""What this is."""\n\nx = 1\n', 'os')).toBe(
      '#!/usr/bin/env python3\n# coding: utf-8\n"""What this is."""\nimport os\n\nx = 1\n',
    );
    expect(put('"""\nLong\ntext.\n"""\nfrom __future__ import annotations\n\nx = 1\n', 'os')).toBe(
      '"""\nLong\ntext.\n"""\nfrom __future__ import annotations\nimport os\n\nx = 1\n',
    );
  });

  it('an import further down, after code, is not the head of the file', () => {
    expect(put('import os\n\nx = 1\nimport sys\n', 'json')).toBe('import os\nimport json\n\nx = 1\nimport sys\n');
  });

  it('a file that ends without a line break gets one before the import', () => {
    expect(put('import os', 'sys')).toBe('import os\nimport sys\n');
  });
});

describe('the modules offered for what was typed', () => {
  const modules = ['os', 'pathlib', 'pytest', 'pytz', 'sqlalchemy'];

  it('those that start with it, not the ones the file has or the server offers', () => {
    expect(modulesToOffer('py', modules, new Set())).toEqual(['pytest', 'pytz']);
    expect(modulesToOffer('pyt', modules, new Set(['pytz']))).toEqual(['pytest']);
    expect(modulesToOffer('pytest', modules, new Set())).toEqual(['pytest']);
    expect(modulesToOffer('Py', modules, new Set())).toEqual([]);
  });

  it('nothing for one letter', () => {
    expect(modulesToOffer('p', modules, new Set())).toEqual([]);
  });
});
