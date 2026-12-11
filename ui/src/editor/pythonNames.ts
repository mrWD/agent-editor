import { syntaxTree } from '@codemirror/language';
import { RangeSetBuilder, type Extension } from '@codemirror/state';
import { Decoration, ViewPlugin, type DecorationSet, type EditorView, type ViewUpdate } from '@codemirror/view';

/**
 * Two kinds of names in Python that its grammar calls plain variables, and
 * that read better told apart:
 *
 * - a type where one is written down: `name: str`, `-> bool`, `list[Wallet]`;
 * - the name an argument is passed under: `status_code` in `f(status_code=404)`.
 *
 * Which is which follows from where a name stands in the tree, not from what
 * it means: a name inside an annotation is a type, a name in a list of
 * arguments with "=" after it is the name of one. Nothing is looked up, so a
 * type that is used as a value somewhere else keeps the colour of a variable.
 */

const type = Decoration.mark({ class: 'cm-name-type' });
const given = Decoration.mark({ class: 'cm-name-given' });

function build(view: EditorView): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const tree = syntaxTree(view.state);
  for (const { from, to } of view.visibleRanges) {
    // How many annotations the walk is inside of. A string or a call inside one is not a type.
    let annotations = 0;
    let apart = 0;
    tree.iterate({
      from,
      to,
      enter(node) {
        if (node.name === 'TypeDef') annotations++;
        else if (annotations > 0 && (node.name === 'ArgList' || node.name === 'String')) apart++;
        else if (node.name === 'VariableName' || node.name === 'PropertyName') {
          if (annotations > 0 && apart === 0) builder.add(node.from, node.to, type);
          else if (node.name === 'VariableName') {
            const here = node.node;
            if (here.parent?.name === 'ArgList' && here.nextSibling?.name === 'AssignOp') {
              builder.add(node.from, node.to, given);
            }
          }
        }
      },
      leave(node) {
        if (node.name === 'TypeDef') annotations--;
        else if (annotations > 0 && (node.name === 'ArgList' || node.name === 'String')) apart--;
      },
    });
  }
  return builder.finish();
}

/** Colours the types and the names of passed arguments in Python. Goes with the language. */
export function pythonNames(): Extension {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = build(view);
      }
      update(update: ViewUpdate) {
        // The tree is read further as the file is scrolled and while a long file is still being parsed.
        if (update.docChanged || update.viewportChanged || syntaxTree(update.startState) !== syntaxTree(update.state)) {
          this.decorations = build(update.view);
        }
      }
    },
    { decorations: (plugin) => plugin.decorations },
  );
}
