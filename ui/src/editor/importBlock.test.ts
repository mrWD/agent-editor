import { foldable, foldedRanges } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { folding } from './folding';
import {
  importBlock,
  importFolding,
  importKindOf,
  importsRange,
  withImportsFolded,
  type ImportBlock,
  type ImportKind,
} from './importBlock';

/** The block of a text written as lines. */
function blockOf(kind: ImportKind, lines: string[]): ImportBlock | null {
  return importBlock(lines.length, (number) => lines[number - 1]!, kind);
}

describe('importKindOf', () => {
  it('knows the languages whose imports fold, by the ending of the file', () => {
    expect(importKindOf('shop/models.py')).toBe('python');
    expect(importKindOf('src/app.ts')).toBe('script');
    expect(importKindOf('src/App.TSX')).toBe('script');
    expect(importKindOf('server.cjs')).toBe('script');
    expect(importKindOf('Main.java')).toBe('java');
    expect(importKindOf('build.gradle.kts')).toBe('kotlin');
    expect(importKindOf('main.go')).toBe('go');
    expect(importKindOf('src/lib.rs')).toBe('rust');
    expect(importKindOf('App.swift')).toBe('swift');
    expect(importKindOf('list.hpp')).toBe('c');
  });

  it('knows no imports in any other file', () => {
    for (const path of ['README.md', 'Makefile', 'notes.txt', '.py', 'styles.css']) {
      expect(importKindOf(path)).toBeNull();
    }
  });
});

describe('importBlock', () => {
  it('takes the imports of a Python file in a row, with the empty lines and comments between them', () => {
    const block = blockOf('python', [
      'import datetime',
      'from decimal import Decimal',
      '',
      '# the database',
      'from sqlalchemy import ForeignKey',
      'from sqlalchemy.orm import Mapped, mapped_column',
      '',
      'from shop.database import Base',
      '',
      '',
      'class Order(Base):',
      '    pass',
    ]);
    expect(block).toEqual({ first: 1, last: 8, count: 5 });
  });

  it('passes over what stands before the imports of a Python file and is no part of them', () => {
    const block = blockOf('python', [
      '#!/usr/bin/env python3',
      '# -*- coding: utf-8 -*-',
      '"""Orders of the shop.',
      '',
      'import this is only said here.',
      '"""',
      'from __future__ import annotations',
      '',
      'import os',
      'import sys',
      'x = 1',
    ]);
    expect(block).toEqual({ first: 9, last: 10, count: 2 });
    expect(blockOf('python', ['"""One line says it."""', 'import os', 'import sys'])).toEqual({
      first: 2,
      last: 3,
      count: 2,
    });
    expect(blockOf('python', ["'''Said", "in two lines.'''", 'import os', 'import sys'])?.first).toBe(3);
  });

  it('follows an import of Python over the lines it is broken into', () => {
    const block = blockOf('python', [
      'from shop.models import (',
      '    Order,  # an order (with a bracket in a comment',
      '    Customer,',
      ')',
      'import os, \\',
      '    sys',
      'print(os)',
    ]);
    expect(block).toEqual({ first: 1, last: 6, count: 2 });
  });

  it('ends the block at the first line that is no import', () => {
    const lines = ['import os', 'import sys', 'if os.name:', '    import json', 'import re'];
    expect(blockOf('python', lines)).toEqual({ first: 1, last: 2, count: 2 });
    // A comment after the last import belongs to what comes next.
    expect(blockOf('python', ['import os', 'import sys', '', '# the settings', 'DEBUG = True'])?.last).toBe(2);
  });

  it('finds no block where a file begins with something else, or has imports only further down', () => {
    expect(blockOf('python', ['x = 1', 'import os', 'import sys'])).toBeNull();
    expect(blockOf('python', ['def main():', '    import os', '    import sys'])).toBeNull();
    expect(blockOf('python', ['# only a comment', ''])).toBeNull();
    expect(blockOf('python', [])).toBeNull();
    expect(blockOf('script', ['export const a = 1;', "import b from './b';"])).toBeNull();
  });

  it('counts one import as one, however many lines it takes', () => {
    expect(blockOf('python', ['import os', '', 'x = 1'])).toEqual({ first: 1, last: 1, count: 1 });
    expect(blockOf('script', ['import {', '  a,', '  b,', "} from './ab';", 'a();'])).toEqual({
      first: 1,
      last: 4,
      count: 1,
    });
  });

  it('takes import, import type and a leading require in JavaScript and TypeScript', () => {
    const block = blockOf('script', [
      '#!/usr/bin/env node',
      "'use strict';",
      '// what the file needs',
      "import path from 'node:path';",
      "import type { Order } from './order';",
      'import {',
      '  addOrder, // adds (one',
      '  listOrders,',
      "} from './orders';",
      '/* the old',
      '   way */',
      "const fs = require('node:fs');",
      "const { join } = require('node:path');",
      "require('./setup');",
      "import './styles.css';",
      '',
      'const orders = [];',
    ]);
    expect(block).toEqual({ first: 4, last: 15, count: 7 });
  });

  it('takes a call of import, and what is read from import.meta, for code', () => {
    expect(blockOf('script', ["import a from './a';", "import('./b');", "import c from './c';"])).toEqual({
      first: 1,
      last: 1,
      count: 1,
    });
    expect(blockOf('script', ['import.meta.url;', "import a from './a';"])).toBeNull();
  });

  it('takes the imports of Java after its package, and those of Kotlin', () => {
    const java = ['/*', ' * A licence.', ' */', 'package shop.orders;', '', 'import java.util.List;'];
    expect(blockOf('java', [...java, 'import static java.util.Map.entry;', '', 'public class Orders {}'])).toEqual({
      first: 6,
      last: 7,
      count: 2,
    });
    const kotlin = [
      '@file:JvmName("Orders")',
      'package shop.orders',
      '',
      'import java.util.*',
      'import shop.Base as B',
    ];
    expect(blockOf('kotlin', [...kotlin, '', 'class Orders'])).toEqual({ first: 4, last: 5, count: 2 });
  });

  it('takes single imports of Go in a row as a block, and one bracketed import as one', () => {
    expect(
      blockOf('go', ['// Package main.', 'package main', '', 'import "fmt"', 'import "os"', '', 'func main() {}']),
    ).toEqual({ first: 4, last: 5, count: 2 });
    expect(blockOf('go', ['package main', 'import (', '\t"fmt"', '\t"os"', ')', 'func main() {}'])).toEqual({
      first: 2,
      last: 5,
      count: 1,
    });
  });

  it('takes use and extern crate of Rust, with the attributes that stand on them', () => {
    const block = blockOf('rust', [
      '//! Orders of the shop.',
      '#![allow(dead_code)]',
      '',
      'extern crate serde;',
      'use std::collections::{',
      '    BTreeMap,',
      '    HashMap,',
      '};',
      '#[cfg(unix)]',
      'use std::os::unix::fs::PermissionsExt;',
      'pub(crate) use orders::Order;',
      '',
      '#[derive(Debug)]',
      'struct Shop;',
    ]);
    expect(block).toEqual({ first: 4, last: 11, count: 4 });
  });

  it('takes the imports of Swift, and the includes of C and C++ inside the guard of a header', () => {
    expect(blockOf('swift', ['// App', 'import Foundation', '@testable import Shop', '', 'struct App {}'])).toEqual({
      first: 2,
      last: 3,
      count: 2,
    });
    const header = ['#ifndef SHOP_H', '#define SHOP_H', '', '#include <stdio.h>', '#include "orders.h"', ''];
    expect(blockOf('c', [...header, 'int main(void);', '#endif'])).toEqual({ first: 4, last: 5, count: 2 });
    expect(blockOf('c', ['#pragma once', '#include <vector>', '#  include <string>', 'class A {};'])).toEqual({
      first: 2,
      last: 3,
      count: 2,
    });
  });
});

describe('importFolding', () => {
  const text = 'import os\nimport sys\n\nfrom shop import Base\n\n\nclass Order(Base):\n    pass\n';
  const python = (doc: string) => EditorState.create({ doc, extensions: [folding(), importFolding('python')] });
  const hidden = (state: EditorState, number: number) => {
    const line = state.doc.line(number);
    const range = foldable(state, line.from, line.to);
    return range ? state.doc.sliceString(range.from, range.to) : null;
  };

  it('folds the block from the line of its first import, and from no other line', () => {
    const state = python(text);
    expect(hidden(state, 1)).toBe('\nimport sys\n\nfrom shop import Base');
    expect(hidden(state, 2)).toBeNull();
    expect(hidden(state, 4)).toBeNull();
  });

  it('folds nothing where there is one import, or no language whose imports are known', () => {
    expect(hidden(python('import os\n\nx = 1\n'), 1)).toBeNull();
    expect(importsRange(python('import os\n\nx = 1\n'))).toBeNull();
    const plain = EditorState.create({ doc: text, extensions: [folding(), importFolding(null)] });
    expect(importsRange(plain)).toBeNull();
    expect(withImportsFolded(plain)).toBe(plain);
  });

  it('follows the text as it changes', () => {
    const state = python(text);
    const more = state.update({ changes: { from: state.doc.line(4).to, insert: '\nimport re' } }).state;
    expect(hidden(more, 1)).toBe('\nimport sys\n\nfrom shop import Base\nimport re');
    const none = state.update({ changes: { from: 0, insert: 'x = 1\n' } }).state;
    expect(importsRange(none)).toBeNull();
  });

  it('gives a file with its imports folded, for a file that opens that way', () => {
    const state = withImportsFolded(python(text));
    const folds: string[] = [];
    foldedRanges(state).between(0, state.doc.length, (from, to) => void folds.push(state.doc.sliceString(from, to)));
    expect(folds).toEqual(['\nimport sys\n\nfrom shop import Base']);
  });
});
