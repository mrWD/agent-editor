import { describe, expect, it } from 'vitest';
import {
  importDetail,
  importedBy,
  importedNames,
  importLine,
  importOrder,
  importPlace,
  importRank,
  importTitle,
  kindOfName,
  moduleOfPath,
  modulesToOffer,
  nameImport,
  namesToOffer,
  undefinedName,
  type Importable,
} from './pythonImports';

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

/** A text after a name of a module was imported into it. */
const imported = (text: string, module: string, name: string) => {
  let out = text;
  // From the end of the text backwards, so one change does not move the place of another.
  for (const change of [...nameImport(text, module, name)].sort((one, other) => other.from - one.from)) {
    out = out.slice(0, change.from) + change.insert + out.slice(change.to);
  }
  return out;
};

describe('the import of a name of a module', () => {
  const app = '\napp = FastAPI()\napp.mount("/static", StaticFiles(directory="static"))\n';

  it('a line of its own under the imports the file has', () => {
    expect(imported(`from fastapi import FastAPI\n${app}`, 'fastapi.staticfiles', 'StaticFiles')).toBe(
      `from fastapi import FastAPI\nfrom fastapi.staticfiles import StaticFiles\n${app}`,
    );
    expect(imported('x = StaticFiles()\n', 'fastapi.staticfiles', 'StaticFiles')).toBe(
      'from fastapi.staticfiles import StaticFiles\nx = StaticFiles()\n',
    );
    expect(importLine('', 0, 'fastapi.staticfiles', 'StaticFiles')).toBe(
      'from fastapi.staticfiles import StaticFiles\n',
    );
  });

  it('joins the line that imports from the same module already', () => {
    expect(imported(`import os\nfrom fastapi import FastAPI\n${app}`, 'fastapi', 'Depends')).toBe(
      `import os\nfrom fastapi import FastAPI, Depends\n${app}`,
    );
    // What is written after the names stays after them.
    expect(imported('from fastapi import FastAPI, Request  # the app\n', 'fastapi', 'Depends')).toBe(
      'from fastapi import FastAPI, Request, Depends  # the app\n',
    );
    expect(imported('from fastapi import (FastAPI, Request)\n', 'fastapi', 'Depends')).toBe(
      'from fastapi import (FastAPI, Request, Depends)\n',
    );
    // Another module whose name only begins the same way is another line.
    expect(imported('from fastapi.routing import APIRouter\n', 'fastapi', 'Depends')).toBe(
      'from fastapi.routing import APIRouter\nfrom fastapi import Depends\n',
    );
    expect(imported('from fastapi_utils import Thing\n', 'fastapi', 'Depends')).toBe(
      'from fastapi_utils import Thing\nfrom fastapi import Depends\n',
    );
  });

  it('a list in brackets over several lines gets the name on a line of its own, written like the others', () => {
    expect(
      imported('from fastapi import (\n    FastAPI,\n    Request,  # incoming\n)\n\nx = 1\n', 'fastapi', 'Depends'),
    ).toBe('from fastapi import (\n    FastAPI,\n    Request,  # incoming\n    Depends,\n)\n\nx = 1\n');
    // No comma after the last name: it gets one, and the new name is written as the last was.
    expect(imported('from fastapi import (\n  FastAPI,\n  Request  # incoming\n)\n', 'fastapi', 'Depends')).toBe(
      'from fastapi import (\n  FastAPI,\n  Request,  # incoming\n  Depends\n)\n',
    );
    // The bracket closes on the line of the last name.
    expect(imported('from fastapi import (FastAPI,\n                     Request)\n', 'fastapi', 'Depends')).toBe(
      'from fastapi import (FastAPI,\n                     Request, Depends)\n',
    );
    expect(imported('from fastapi import (FastAPI,\n)\n', 'fastapi', 'Depends')).toBe(
      'from fastapi import (FastAPI,\n    Depends,\n)\n',
    );
  });

  it('changes nothing when the line has the name, or everything, already', () => {
    expect(nameImport('from fastapi import FastAPI, Depends\n', 'fastapi', 'Depends')).toEqual([]);
    expect(nameImport('from fastapi import (\n    Depends,\n)\n', 'fastapi', 'Depends')).toEqual([]);
    expect(nameImport('from fastapi import *\n', 'fastapi', 'Depends')).toEqual([]);
    // Imported under another name, it is not there under its own.
    expect(imported('from fastapi import Depends as Needs\n', 'fastapi', 'Depends')).toBe(
      'from fastapi import Depends as Needs, Depends\n',
    );
  });

  it('a line it cannot write into, or one that is not at the head of the file, is left alone', () => {
    expect(imported('from fastapi import FastAPI, \\\n    Request\n', 'fastapi', 'Depends')).toBe(
      'from fastapi import FastAPI, \\\n    Request\nfrom fastapi import Depends\n',
    );
    expect(imported('import os\n\nx = 1\nfrom fastapi import FastAPI\n', 'fastapi', 'Depends')).toBe(
      'import os\nfrom fastapi import Depends\n\nx = 1\nfrom fastapi import FastAPI\n',
    );
    expect(imported('if TYPE_CHECKING:\n    from fastapi import FastAPI\n', 'fastapi', 'Depends')).toBe(
      'from fastapi import Depends\nif TYPE_CHECKING:\n    from fastapi import FastAPI\n',
    );
  });
});

describe('the names offered of those the core lists', () => {
  const found: Importable[] = [
    { name: 'Routes', module: 'app.urls', own: true },
    { name: 'Router', module: 'app.main', own: true },
    { name: 'Router', module: 'fastapi', own: false },
    { name: 'Router', module: 'fastapi.routing', own: false },
    { name: 'Router', module: 'fastapi.routing', own: false },
  ];
  const shown = (names: Importable[]) => names.map((one) => `${one.name} ${one.module}`);

  it('a name that several modules have is offered once for each', () => {
    expect(shown(namesToOffer(found, new Set(), null, []))).toEqual([
      'Routes app.urls',
      'Router app.main',
      'Router fastapi',
      'Router fastapi.routing',
    ]);
  });

  it('not what the file imports already, nor what its own module defines', () => {
    expect(shown(namesToOffer(found, new Set(['Router']), null, []))).toEqual(['Routes app.urls']);
    expect(shown(namesToOffer(found, new Set(), 'app.main', []))).toEqual([
      'Routes app.urls',
      'Router fastapi',
      'Router fastapi.routing',
    ]);
  });

  it('not what the server offers itself: a name it knows in the file, or the same name from the same module', () => {
    expect(shown(namesToOffer(found, new Set(), null, [{ label: 'Routes', module: null }]))).toEqual([
      'Router app.main',
      'Router fastapi',
      'Router fastapi.routing',
    ]);
    const served = [
      { label: 'Router', module: 'fastapi' },
      { label: 'Router', module: 'starlette.routing' },
    ];
    expect(shown(namesToOffer(found, new Set(), null, served))).toEqual([
      'Routes app.urls',
      'Router app.main',
      'Router fastapi.routing',
    ]);
  });

  it('the project’s own stand before its packages, and both before the rest', () => {
    const used = new Set(['fastapi', 'app']);
    const ranks = [
      importRank('app.urls', true, used),
      importRank('fastapi.staticfiles', false, used),
      importRank('starlette.staticfiles', false, used),
    ];
    expect(ranks).toEqual([...ranks].sort((one, other) => other - one));
    expect(new Set(ranks).size).toBe(3);
    // All of them after what the file itself knows, which has no rank at all.
    expect(Math.max(...ranks)).toBeLessThan(0);
  });

  it('among equals, a name from the top of a package stands before one from deep inside it', () => {
    const rows: [string, string][] = [
      ['Dependant', 'fastapi.dependencies.models'],
      ['Depends', 'fastapi.params'],
      ['Depends', 'fastapi.param_functions'],
      ['DependencyScopeError', 'fastapi.exceptions'],
      ['Depends', 'fastapi'],
    ];
    const ordered = [...rows].sort((one, other) => importOrder(...one).localeCompare(importOrder(...other)));
    expect(ordered.map((row) => row.join(' '))).toEqual([
      'Depends fastapi',
      'DependencyScopeError fastapi.exceptions',
      'Depends fastapi.param_functions',
      'Depends fastapi.params',
      'Dependant fastapi.dependencies.models',
    ]);
  });

  it('the module is said beside the name, and what the server marks as an import is read the same way', () => {
    expect(importDetail('fastapi.staticfiles')).toBe('Auto-import from fastapi.staticfiles');
    expect(importedBy({ detail: 'Auto-import', labelDetails: { description: 'starlette.responses' } })).toBe(
      'starlette.responses',
    );
    expect(importedBy({ detail: 'class', labelDetails: { description: 'starlette.responses' } })).toBeNull();
    expect(importedBy({ detail: 'Auto-import' })).toBeNull();
    expect(importedBy({})).toBeNull();
  });

  it('the kind of a name is told by how it is written', () => {
    expect(['LIMIT', 'HTTP_200_OK', 'StaticFiles', 'T', 'get_db', 'engine'].map(kindOfName)).toEqual([
      'constant',
      'constant',
      'class',
      'class',
      'variable',
      'variable',
    ]);
  });
});

describe('the module a file is', () => {
  it('by its path from the folder of the task, or from src', () => {
    expect(moduleOfPath('app/models.py')).toBe('app.models');
    expect(moduleOfPath('app/__init__.py')).toBe('app');
    expect(moduleOfPath('main.py')).toBe('main');
    expect(moduleOfPath('src/shop/cart.py')).toBe('shop.cart');
  });

  it('none for a file nobody imports by name', () => {
    expect(moduleOfPath('my-scripts/tool.py')).toBeNull();
    expect(moduleOfPath('__init__.py')).toBeNull();
    expect(moduleOfPath('notes.md')).toBeNull();
  });
});

describe('a name a problem calls unknown', () => {
  it('as Pyright and pyflakes say it', () => {
    expect(undefinedName('"StaticFiles" is not defined')).toBe('StaticFiles');
    expect(undefinedName("undefined name 'StaticFiles'")).toBe('StaticFiles');
    expect(undefinedName('"Привет_1" is not defined')).toBe('Привет_1');
  });

  it('nothing for a problem about something else', () => {
    expect(undefinedName('Import "fastapi" could not be resolved')).toBeNull();
    expect(undefinedName('"x" is possibly unbound')).toBeNull();
    expect(undefinedName('"a.b" is not defined')).toBeNull();
    expect(undefinedName('')).toBeNull();
  });

  it('its fix says what is imported and where from', () => {
    expect(importTitle('StaticFiles', 'fastapi.staticfiles')).toBe('Import StaticFiles from fastapi.staticfiles');
  });
});
