"""Names a Rust file imports at its top that only code under #[cfg(unix)] uses.

On Windows such an import is unused, and the linter there refuses the file (`-D warnings`). A Mac
or a Linux machine never sees it, so the mistake is found only by the checks, a push later.

    python3 scripts/unix-only-imports.py crates/core/tests/*.rs crates/core/src/*.rs \
        crates/core/src/**/*.rs crates/mock-agent/src/*.rs crates/shell/src/*.rs

Rough on purpose: it cuts out what follows each #[cfg(unix)] and looks whether a name that is
written out somewhere is still written anywhere else. Exit code 1 when it finds one.
"""
import re, sys, pathlib

def without_unix(text):
    out, i = [], 0
    for m in re.finditer(r'#\[cfg\((?:unix|not\(windows\)|target_os = "macos")\)\]', text):
        if m.start() < i:
            continue
        out.append(text[i:m.start()])
        j = m.end()
        brace, semi = text.find('{', j), text.find(';', j)
        if semi != -1 and (brace == -1 or semi < brace):
            i = semi + 1
            continue
        depth, k = 0, brace
        while k < len(text):
            if text[k] == '{': depth += 1
            elif text[k] == '}':
                depth -= 1
                if depth == 0: break
            k += 1
        i = k + 1
    out.append(text[i:])
    return ''.join(out)

bad = 0
for name in sys.argv[1:]:
    text = pathlib.Path(name).read_text()
    rest = without_unix(text)
    for use in re.finditer(r'^use ([^;]+);', rest, re.M):
        body = use.group(1)
        if body.rstrip().endswith('*'):
            continue
        names = re.findall(r'(?:\bas\s+)?\b([A-Za-z_][A-Za-z0-9_]*)\s*(?=[,}]|$)', body.replace('\n', ' '))
        code = rest[:use.start()] + rest[use.end():]
        whole = text.replace(use.group(0), '')
        for one in names:
            if one in ('self', 'crate', 'super'):
                continue
            word = r'\b' + re.escape(one) + r'\b'
            # A trait is used through its methods and is named nowhere: only a name that is written
            # out somewhere, and nowhere outside the Unix-only parts, is one the linter will refuse.
            if re.search(word, whole) and not re.search(word, code):
                print(f'{name}: `{one}` is imported at the top and used only under cfg(unix)')
                bad += 1
sys.exit(1 if bad else 0)
