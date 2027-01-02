# Text Encoding and Line Break Plan

## TODO

- Status bar
   - We might need a status bar in the footer area to display information like encoding and line break mode.
   - The status bar could show additional info that editors commonly expose, e.g., current line, column, syntax highlighting language, etc.
   - Clicking a status bar item such as encoding should allow the user to change it.
   - The same change should be possible via a command that shows up in Ctrl+P.

## Purpose

The Text and Markdown editors must be able to edit text files in all common encodings, and a save must change only what the user edited.

Status: planned, not started. Start this work on its own branch after the Obsidian bases work ([MARKDOWN_BASES_PLAN.md](MARKDOWN_BASES_PLAN.md)) is merged, because it changes the read and write code that bases also use.

**Simplicity is a requirement.** There is one read path, one write path, and one place that decides the encoding.

## The Problem

A test in Chromium and Firefox opened small files in both editors, typed one letter, and saved. The user got no message in any of these cases.

| File | What a save does today |
|---|---|
| UTF-8 with a byte order mark (BOM) | Removes the BOM |
| Windows line breaks (CRLF) | Changes all line breaks in the file to LF |
| Windows-1252 | Replaces each special character permanently: `Grüße` becomes `Gr��e` |
| UTF-16 with a BOM (tested only in the Text editor) | Converts the complete file to UTF-8 |

**Causes:**

- `getFileContent` in [api.ts](../frontend/src/services/api.ts) requests text. The browser then decodes the bytes, removes the BOM, and replaces invalid bytes with U+FFFD.
- CodeMirror uses LF for all line breaks, and nothing restores the original ones.
- `writeTextWithEditLock` always writes UTF-8.

`main` has the same code. The problem is thus older than the bases work.

**What is already correct:** bases and cells read the bytes with `readExactViewerText`, and keep the BOM and the line breaks. The server and Companion send the bytes of a file without a change.

## Decisions

| Topic | Decision |
|---|---|
| Main rule | A save changes only what the user edited. The encoding, the BOM, and the line breaks stay as they were. |
| UTF-8 and UTF-16 | Users can edit both, with or without a BOM. |
| Other encodings | Sambee guesses the encoding, and users can edit the file. If the guess is wrong, the user can change the encoding. |
| Line breaks | The saved file has the same line break style as before. |
| Characters that the encoding does not have | Sambee never replaces them silently. It asks the user. |
| Where the encoding is decided | In the browser. Then there is one implementation for SMB connections, local drives, and archives, and a change of the encoding needs no new request. |
| Bases, cells, and the note index | They accept only UTF-8, as today. |
| New files | UTF-8 without a BOM, and LF, as today |

### Not in scope

- UTF-32, UTF-7, and EBCDIC
- Files that contain parts in different encodings
- A setting for the default encoding, and an encoding for each connection or folder
- A command that changes the line breaks of a file
- The encoding of files that desktop apps edit through Companion

## Reuse of the Existing Guess

Sambee already has one guess, but it is for file **names** in ZIP archives, not for the content of files:

- `_decode_name` in [zip_reader.py](../backend/app/services/archive/zip_reader.py) for SMB connections
- The same rule in [archive.rs](../companion/src-tauri/src/server/archive.rs) for local drives, with its own CP437 table

It uses the declared encoding first, then strict UTF-8, then CP437. A search of the code and of the history of all branches found no other guess.

| Part | Plan |
|---|---|
| The rule | Reuse it. The declared encoding (BOM) comes first, then strict UTF-8, then old encodings. |
| The last step | Improve it. A fixed old encoding is often wrong. The new guess compares several encodings. |
| The code | Do not reuse it. It is in Python and Rust. Two implementations of the better guess could give different results for the same file. |
| The names in ZIP archives | Optional stage 4 improves them with the same rule. |

## How Sambee Finds the Encoding

Use the first step that gives a result:

1. The encoding that the user chose for the open file. For an encoding from an earlier visit, see [Open Questions](#open-questions).
1. The BOM: UTF-8, UTF-16 LE, or UTF-16 BE
1. UTF-16 without a BOM, if almost all high bytes of the 16-bit units are zero. This step must come before UTF-8, because such a file can also be valid UTF-8.
1. Strict UTF-8. Text in an old encoding is almost never valid UTF-8 by accident. Most files end here.
1. Mostly UTF-8: if more than 90% of the special characters are valid UTF-8 (a first value, to be tested), the file is a damaged UTF-8 file. Show it as UTF-8. See [Damaged UTF-8 files](#damaged-utf-8-files).
1. The guess between the old encodings

### The guess

1. Use only the lines that contain bytes above 127. All other lines look the same in each encoding.
1. Decode these lines with each candidate.
1. Remove a candidate if it has invalid bytes, or if encoding its text again does not give the same bytes.
1. Give penalty points for text that is not plausible. See the table below.
1. Use the candidate with the fewest points. Candidates for the languages of the user get an advantage. These are the language of Sambee, the regional locale, and `navigator.languages`.

| Sign of a wrong encoding | Points |
|---|---|
| Control character or private-use character | 10 |
| Symbol between two letters, for example `Gr÷ße` | 3 |
| Uppercase letter after a lowercase letter, for example `GrÜáe` | 2 |
| Latin letter next to a letter of another script | 2 |
| Box-drawing character | 2 |
| Half-width katakana, and letters that are rare in old text, for example `ƒ` and `Þ` | 1 |
| Encoding that does not belong to a language of the user | 0.5 for the complete text |

Divide the sum of all character points by the number of special characters. [The prototype](#appendix-prototype-of-the-guess) contains the details.

### Measurements

A prototype guessed the encoding of 60 short lines in 11 languages. Each line was in a script of 60 more lines with only ASCII, which is the most difficult case.

| Method | Correct text | Download size (gzip) |
|---|---|---|
| This guess, browser in the language of the file | 59 of 60 | Very small |
| This guess, browser in English | 37 of 60 | Very small |
| `chardet` 2.2.3 | 21 of 60 | 12 KB |

- For Western European languages, the guess was correct for all 27 lines with each tested browser language. 7 of these lines used the DOS encoding CP850, which `chardet` does not know.
- With a browser in English, the guess was weak for Russian, Chinese, and Korean. For this reason, users must be able to change the encoding.
- `jschardet` 4.1.0 was good for Asian languages, but it found only 12 of 18 Western European lines in another test, and it has 712 KB.

**Decision:** write the guess in Sambee, without a library. The sample is small and was made for this test. Stage 2 must repeat the test with more text, and with files from real programs.

### A wrong guess does not damage the file

Sambee uses an encoding only if the same encoding can write back all bytes of the file. Therefore, a wrong guess shows wrong characters, but a save keeps all bytes that the user did not edit. Only new special characters are then wrong. Windows-1252 can keep each possible byte, so there is always an encoding that works.

### Damaged UTF-8 files

One wrong byte in a UTF-8 file must not change the display of all other special characters. Sambee shows such a file as UTF-8, and it is read-only. This is the only case in which a file is read-only because of its encoding. The message says what the user can do: select another encoding, for example Windows-1252. Then all bytes stay, and editing is possible.

## Supported Encodings

| Group | Encodings |
|---|---|
| Unicode | UTF-8, UTF-8 with BOM, UTF-16 LE, UTF-16 BE |
| Western European | Windows-1252, ISO-8859-15, CP850, CP437 |
| Central European | Windows-1250, ISO-8859-2, CP852 |
| Cyrillic | Windows-1251, KOI8-R, CP866 |
| Other alphabets | Windows-1253 to Windows-1258: Greek, Turkish, Hebrew, Arabic, Baltic, Vietnamese |
| Asian | Shift_JIS, EUC-JP, EUC-KR, GB18030, Big5 |

UTF-8 and UTF-16 need no library. Browsers can decode most of the others, but they cannot encode them, and they do not know CP437, CP850, and CP852.

**Recommendation for the others:** `iconv-lite/codecs`, MIT license, no dependencies. With all encodings in the table, it has 87 KB (gzip). Without the Asian ones, it has 8 KB. The browser loads it only for a file that is not Unicode.

Version 1.0 appeared on 28 December 2026, so check its state again before the start. If it is not stable, build the encoders from the decoders of the browser: decode all possible byte sequences one time, and turn the table around. CP437, CP850, and CP852 then need small tables of their own, and GB18030 is not complete.

Follow the [dependency workflow](../website/content/docs/5.0/developer-guide/release-and-versioning/dependency-update-workflow/index.md), or its newer version.

## Line Breaks

The editors always work with LF. The conversion is only at the border: after the read, and before the write.

| File | Save |
|---|---|
| Only one style (LF, CRLF, or CR) | The same style for all lines |
| Mixed styles | All lines before the first changed line and after the last changed line keep their own line breaks. Lines between them get the most common style of the file. |
| No line break | LF for new lines |

For mixed styles, compare the lines of the old and the new text from both ends. This needs no change in CodeMirror. If a user changes the first and the last line of a mixed file, all lines between them get one style. This limit is acceptable, because such files are rare.

Bases and cells do not use this conversion. They change single lines in the original text.

## User Interface

Before the implementation, read the [dialog pattern](../website/content/docs/4.0/developer-guide/frontend-architecture/settings-form-dialog-pattern/index.md).

**Show the encoding.** If the file is not UTF-8, the encoding is next to the file name, for example **Windows-1252**. A click opens the selection. Files in UTF-8 show nothing, because users do not need this information. On phones, the encoding is in the menu **More actions**.

**Change encoding.** This command is for a wrong guess. It reads the same bytes in another way, and writes nothing. It is in the command palette of both editors, also for files in UTF-8.

- The list starts with the best guesses, and then shows all encodings in groups.
- Each entry shows the first line with special characters in this encoding. The user can thus see which one is correct, without knowledge about encodings.
- An encoding that cannot keep all bytes is not available. The list says this.
- If there are unsaved changes, Sambee asks first: **Discard changes** or **Cancel**. The new characters have no clear meaning in the other encoding.

**Convert to another encoding.** This command keeps the text, and the next save writes it in the new encoding. It also counts as an unsaved change. Use the same list, but without the lines of text.

**New characters that do not fit.** Example: the user types `→` into a file in Windows-1252. The save stops before it writes, and a dialog shows the characters and the first line that contains one:

> **Some characters cannot be saved**
> The encoding Windows-1252 does not contain → (line 12). Save the file as UTF-8, or go back and change the text.
>
> **Save as UTF-8** | **Go back**

**Other viewers of text:** files in archives and read-only files also use the guess and **Change encoding**. **Convert to another encoding** is not available there.

## Implementation

### One read path and one write path

| Part | Responsibility |
|---|---|
| `utils/textFile/textFormat.ts` | `TextFormat` (encoding and BOM), and the list of the supported encodings |
| `utils/textFile/decodeText.ts` | Bytes to text without BOM, its format, and if the format is certain, guessed, or chosen by the user |
| `utils/textFile/encodeText.ts` | Text and format to bytes. It throws an error with the characters that do not fit. |
| `utils/textFile/legacyEncodings.ts` | The other encodings and the guess. The browser loads it only when necessary. |
| `utils/textFile/lineBreaks.ts` | Editor text to file text, and back |

- **Read:** `readTextFile` replaces `readViewerText`, `readExactViewerText`, and `readMarkdownSource`. A `text` request always gets bytes, so `getFileContent` and the option `exact` go away. `VersionedText` gets the format.
- **Write:** `writeText` of the edit session in [storageBackends.ts](../frontend/src/services/storageBackends.ts) needs a format and encodes the text. The format is a required parameter, so no caller can forget it. SMB connections and local drives use the same code.
- **Bases and cells:** they refuse each format that is not UTF-8. The BOM is a part of the format, so `updateYaml` and `writeNoteProperty` do not need `splitByteOrderMark` anymore. `parseNote` still needs it, because the note index gets its text from the server.
- **Size limit:** the editors compare the limit with the number of bytes in the file, not with the size of the text in UTF-8.

### Difficult parts

| Situation | Behavior |
|---|---|
| Another program changes the encoding or the line breaks, but not the text, while the editor is open | There is no conflict. The save uses the new format of the file. |
| Another program changes the text and the encoding | The normal question about a changed file. Each version keeps its own format. |
| The user chose an encoding, and the file changes | Use the chosen encoding again if it can keep all bytes. Otherwise, find the encoding again. |
| Recovery of a draft | The draft also stores the format. Drafts without a format get the format of the file. |
| Recovery of a draft for a file with CRLF | The comparison with the file must ignore the line breaks. Today, this possibly shows a false conflict. This is not tested. |
| A save fails because of characters that do not fit | The draft, the edit lock, and the open step (for example, Close) stay as after each other failed save. |
| Large files | The limit is 50 MB. Decoding 11 MB of Windows-1252 took 29 ms in Node. Measure the complete read in the browser, and use a worker only if it is necessary. |

### Stages

Each stage has its own review. Publish stages 1 and 2 in the same release. Stage 1 alone stops the damage, but files in old encodings are then read-only.

| Stage | Content | Effort |
|---|---|---|
| 1. Keep the bytes | One read and write path, BOM, UTF-16, and line breaks. Files in other encodings are read-only until stage 2. | Medium. Both editors and about 10 test files change. |
| 2. Other encodings | The library, the guess, the encoding next to the file name, **Change encoding**, and the dialog for characters that do not fit | Large |
| 3. Convert | **Convert to another encoding**, and new messages in bases | Small |
| 4. Names in ZIP archives (optional) | See below | Medium, with more risk |

**Stage 3, messages in bases:** they say today that the user must change the encoding in another program. They can then offer **Open as text** and **Convert to another encoding**. Also change the related rows in the bases plan.

**Stage 4:** the last step of the guess for names changes from CP437 to the better guess. Python contains all encodings. Rust needs the library `encoding_rs`, which Companion already uses indirectly, and tables for the DOS encodings. The name is also the address of a file in the archive. Therefore, both implementations must give the same result, and it must not depend on the language of the browser. Put test data for both into `shared/`. Do this stage only if users report wrong names.

## Risks

| Risk | Answer |
|---|---|
| The guess is wrong, and the user does not notice it | The encoding is next to the file name, and all bytes that the user did not edit stay. |
| Both editors have complex code for drafts, conflicts, and locks | Change the read and write functions below them, and not these parts. Write the tests for the current behavior first. |
| The Markdown editor changes line breaks in table cells on purpose | Test files with CRLF and tables. |
| Translations | The new texts need all languages of Sambee. |
| The library has problems or becomes large | The library is only in `legacyEncodings.ts`, so a replacement is easy. |

## Tests

Compare the complete file in bytes after each save. A test that checks only the text does not find lost bytes.

- **Unit tests for the format:** each encoding, each BOM, empty files, files with only a BOM, an odd number of bytes in UTF-16, and single surrogates. For random bytes, a decode and an encode must give the same bytes, or the encoding must be refused.
- **Unit tests for line breaks:** each style, mixed styles, no line break at the end, and changes at the start, in the middle, and at the end
- **Guess:** a table of samples by language and encoding, with the minimum number of correct results. It must include files with very few special characters.
- **Requests:** use the real `api.ts` and `storageBackends.ts` for SMB connections and local drives, as in [baseFile.test.ts](../frontend/src/bases/__tests__/baseFile.test.ts).
- **Browser tests in Chromium and Firefox:** open, edit, and save each file type from [The Problem](#the-problem) in both editors. The test "The bytes of a file" in [base-viewer.spec.ts](../frontend/e2e/base-viewer.spec.ts) shows how the fake server handles bytes.
- **Also test:** wrong guess and **Change encoding**, characters that do not fit, conflict with a changed encoding, recovery of a draft, archives, and phones
- **Speed:** run the existing speed tests for the viewers before and after stage 1.

## Documentation

Use the version of the docs for the release that contains this work.

| Page | Change |
|---|---|
| User guide: view and edit text files | Which files can be edited, and how to change a wrong encoding |
| User guide: edit Markdown | Short link to the page above |
| What's New | Old behavior and benefit: a save no longer changes line breaks or special characters |
| Developer guide: viewer architecture | One read and write path, the steps of the decision, and the rule about the bytes |
| Developer guide: Obsidian bases | Replace the part about `readExactViewerText` |

## Open Questions

| Question | Recommendation |
|---|---|
| Does Sambee remember the encoding that the user chose for a file? | Yes, in the browser, for a limited number of files, and delete it at sign-out like drafts and tabs. Otherwise, the user must correct the same file each time. A BOM or valid UTF-8 with special characters wins over a remembered encoding, because then another program converted the file. |
| Are all encodings in the list necessary? | Start with the complete list. The Asian encodings need most of the download, but the browser loads them only for files that are not Unicode. |
| Does **Convert to another encoding** offer all encodings or only UTF-8? | All. For example, old Windows scripts need CP850. |

## Appendix: Prototype of the Guess

This code made the measurements. It is a starting point, not finished code. `iconv` is `iconv-lite` 1.1.0.

```js
const WESTERN = ["windows-1252", "cp850"];
const BY_LANGUAGE = {
  ja: ["shift_jis", "euc-jp"], ko: ["cp949"], "zh-Hans": ["gb18030"], "zh-Hant": ["big5"],
  pl: ["windows-1250", "cp852"], ru: ["windows-1251", "cp866"],
};
const ALL = [...WESTERN, "shift_jis", "euc-jp", "cp949", "gb18030", "big5",
  "windows-1251", "windows-1250", "cp866", "cp852"];
const letter = /\p{L}/u, lower = /\p{Ll}/u, upper = /\p{Lu}/u, latin = /\p{Script=Latin}/u;
const control = /[\u0080-\u009f\ue000-\uf8ff\ufffd]/;

/** Lower is better. */
function penalty(text) {
  let sum = 0, count = 0;
  const chars = [...text];
  chars.forEach((char, index) => {
    if (char.charCodeAt(0) < 128) return;
    count++;
    const before = chars[index - 1] ?? " ", after = chars[index + 1] ?? " ";
    if (control.test(char)) sum += 10;
    else if (!letter.test(char)) {
      if (letter.test(before) && letter.test(after) && char !== "’") sum += 3;
      else if (/[\u2500-\u259f]/.test(char)) sum += 2;
    } else {
      if (upper.test(char) && lower.test(before)) sum += 2;
      if (letter.test(before) && latin.test(before) !== latin.test(char)) sum += 2;
      if (/[\uff61-\uff9f]/.test(char)) sum += 1;
      if (/[ªº¡ƒÞþÐð]/.test(char)) sum += 1;
    }
  });
  return count ? sum / count : 0;
}

function guess(bytes, languages) {
  const preferred = languages.flatMap((language) => BY_LANGUAGE[language] ?? WESTERN);
  let best = null;
  for (const [index, encoding] of [...new Set([...preferred, ...ALL])].entries()) {
    let text;
    try {
      text = iconv.decode(bytes, encoding, { fatal: true });
    } catch {
      continue;
    }
    if (!sameBytes(iconv.encode(text, encoding), bytes)) continue;
    // With the same points, the first encoding wins.
    const points = penalty(text) + (preferred.includes(encoding) ? 0 : 0.5) + index * 0.001;
    if (!best || points < best.points) best = { encoding, points };
  }
  return best?.encoding;
}
```
