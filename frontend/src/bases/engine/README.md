# Bases engine

This folder evaluates Obsidian bases: it reads `.base` files, parses expressions, and runs filters, sorting, groups, and
summaries. It does not know files, the network, or the user interface. The bases worker gives it the notes.

## Source

The code is a changed copy of the MIT-licensed package `@type32/obsidian-bases-parser` 0.5.1. The [license](LICENSE)
applies to it.

- Repository: <https://github.com/CTRL-Neo-Studios/obsidian-bases-parser>
- Commit: `8dcafb67819ca61952a6c53bcb555c2b63aa86c6`
- Supported version of Obsidian: 1.15.1. The fixtures contain the results of this version.

There is no automatic update. To take over a later change, compare that change with this folder and copy it by hand.

## Changes

| Change                                                                                    | Reason                                           |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------ |
| `yaml` replaces `js-yaml`, and errors contain the line                                    | Sambee already uses `yaml`                       |
| Errors are a code with details                                                            | The user interface translates them               |
| `file.backlinks` gives a "not supported" error. `checkView` finds it before a view opens. | It needs the links of all files                  |
| The size and the times of a file can be missing                                           | Not all file servers report them                 |
| Text is sorted in the language of the user                                                | The original uses English                        |
| Each expression runs for all rows before the next one starts, and reports its text first  | If an expression is too slow, Sambee can name it |
| `dayjs` is used only for `format()`                                                       | Sambee formats the other dates                   |
| An expression with a syntax error gives an error                                          | Obsidian shows an empty cell                     |
| The summary `Average` ignores empty values. The function `mean()` is not changed.         | Obsidian counts them as 0                        |
| Long texts from `repeat()` give an error                                                  | The browser cannot create a text of any length   |
| A YAML value that contains itself through an alias gives an error                         | The code that reads a base would never end       |
| A setting or a property with the name `__proto__` is ignored                              | It would replace values without any check        |
| Notes with equal values in a sort are in the order of their paths, not of their names     | As in Obsidian 1.15.1                            |
| Names of properties can differ in upper and lower case, but not in `file.hasProperty()`   | As in Obsidian. The exact name goes first        |
| The host gives the tags of the properties, too, for `file.tags` and `file.hasTag()`       | Obsidian ignores invalid tags there              |

Not copied: the code that writes and edits `.base` files, the filter builder, and the search. The original writes the
complete file again and loses all comments, so Sambee has its own code in `bases/editBase.ts`. It searches in the text
that the table shows.

The fixtures do not contain the vault of the original author.
