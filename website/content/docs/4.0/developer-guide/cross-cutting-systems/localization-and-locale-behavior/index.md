+++
title = "Localization and Locale Behavior"
+++

Localization in Sambee is a typed cross-app system. It affects UI copy, browser formatting, and browser-to-companion behavior.

Use this page when you are adding copy, changing locale behavior, or touching browser-to-companion localization sync.

## Sources of Truth

These files own the localization model:

| Area | Source |
|---|---|
| Browser app translations | `frontend/src/i18n/resources.ts` |
| Companion translations | `companion/src/i18n/resources.ts` |
| Browser app typed wrapper | `frontend/src/i18n/index.ts` |
| Companion typed wrapper | `companion/src/i18n/index.ts` |
| Shared translation terminology | `localization/glossary.json` |

English is the source locale.

Use the shared glossary when you add or update translations. It defines preferred
terms for concepts shared by the browser app and Companion, including the unified
Portuguese catalog. Keep term choices in the glossary, not duplicated in this
page. The localization validator checks configured terms in both apps.

The pseudo-locale `en-XA` is generated from the English translation tree. Do not edit pseudo-locale strings manually.

## Adding New UI Copy

When you add new copy:

1. add the English key to the relevant `EN_TRANSLATIONS` tree
2. use that key from UI code instead of hard-coding a string
3. use the existing translation access pattern for the surface you are editing
4. add or extend tests when the copy sits in a reused or high-risk surface

Typical access patterns are:

- browser app React components: `useTranslation()`
- browser app non-component helpers or config: `translate(...)`
- companion components: `useI18n()` or `translate(...)`

### UI Capitalization

Use these rules for English UI copy in the browser app and Companion:

- Use title case for page and dialog titles, such as **Background Sync** and **System Health**. Capitalize the first and last words and all other words except articles, coordinating conjunctions, and prepositions.
- Use sentence case for section headings, button and menu labels, field labels, tooltips, and messages. Capitalize the first word of each sentence, as in **Open background sync status**.
- Preserve the official spelling and capitalization of product names and acronyms in both cases.

Follow the target locale's capitalization rules in translations. Set the capitalization in each translation string. Do not apply English title case at runtime.

## Type-Safety Rules

Typed translation keys are part of the contract.

- translation keys are type-checked through the i18n type layer
- invalid keys should fail TypeScript compilation
- do not bypass that with casts to `string` or `any`
- keep wrapper signatures typed instead of weakening them for convenience

If localization typing becomes optional, contributors lose one of the main protections against copy drift and key mismatches.

## Compile-Time Guard Fixtures

These files exist specifically to catch regressions in localization typing:

- `frontend/src/i18n/__tests__/typecheck.ts`
- `companion/src/i18n/__tests__/typecheck.ts`

They intentionally include both:

- valid translation calls that must compile
- invalid keys marked with `@ts-expect-error` that must stay invalid

If a change weakens typed keys, these fixtures should fail type checking.

## Language Versus Regional Formatting

Sambee separates UI language from regional formatting.

- language decides which translated copy the UI shows
- regional formatting decides how dates, numbers, and sorting behave

That split matters because users may want English UI with non-US formatting, or any other mixed combination the product supports.

Regional Settings offers a preset for each language with shipped text translations, plus both US and UK English. Choosing a preset changes formatting only; it does not change the UI language.

## Preference Storage Rules

Frontend language and regional formatting preferences are stored separately.

- language preference lives in `localization.language` in current-user settings and is mirrored in local storage under the app locale key
- regional formatting preference lives in `localization.regional_locale` in current-user settings and is mirrored in local storage under `sambee.regional-locale`
- `browser` is the default for both preferences

`browser` means:

- UI language resolves from the browser locale list against the supported translation set
- regional formatting resolves from the browser locale while preserving variants such as `en-GB` versus `en-US`

## Runtime Locale Behavior

Both apps keep document locale metadata aligned with the active locale.

- `document.documentElement.lang` stays synchronized
- text direction stays synchronized through `dir`

Frontend date, number, and sorting behavior should use the locale-aware helpers instead of raw browser-default formatting.

Prefer:

- `frontend/src/utils/localeFormatting.ts`

Frontend React trees that depend on localization preferences should be wrapped in:

- `frontend/src/i18n/LocalePreferencesProvider.tsx`

The user-facing preferences UI lives in:

- `frontend/src/pages/PreferencesSettings.tsx`

Its localization preview shows the resolved UI language and regional locale, including when browser defaults are selected, followed by date and number examples.

## Browser-to-Companion Localization Sync

Localization uses [Shared Settings Delivery](../../companion-architecture/browser-to-companion-trust-model/#shared-settings-delivery) with theme and directory policy. Pairing selects the authoritative server. The backend builds localization from the authenticated user's stored preferences; the browser delivers only a grant.

When the authority changes or becomes unavailable, Companion updates the settings status immediately in Preferences. The localization badge reports synchronized, waiting, failed, or no authority. Browser tabs check authority periodically and resume delivery automatically after their origin becomes the authority again.

Important rules:

- The browser sends its resolved UI language and regional locale with metadata and grant requests. The backend uses each value only when the corresponding user preference is `browser`. The grant binds both values so redemption uses the same localization marker.
- Send these query parameters only to the backend. Companion settings requests accept the abort signal but must not receive backend query options: authentication signs their exact request path and query.
- Companion requires concrete locale tags in localization receipts. After an upgrade, it discards a saved localization section that contains `browser` and waits for the next sync. Other managed settings stay active.
- If an open browser tab omits the regional locale after a server upgrade, reload Sambee. If Companion reports that the server sent unresolved localization, update the server and sync again. Automatic retries stop in both cases.
- Localization has its own canonical payload digest and user scope. An unchanged section is not written again.
- Pairing, login, and an explicit persisted preference change can change the active user. Periodic checks and reconnects cannot switch users.
- Rust persists localization atomically, and native windows mirror effective values into local storage for fast startup.
- Open windows receive localization update events. A new window reads the current native state.
- The stored update timestamp is diagnostic data, not an ordering credential.
- If the webview cannot use the synced regional locale to format the update timestamp, Preferences shows the original timestamp.
- A failed section keeps its last valid values and reports delivery failure independently of directory search.

The separate localhost localization endpoint is retired. Incompatible clients must update; do not restore a parallel synchronizer.

If you change the browser-side locale model, you must check the companion sync path too.

## Scope Rules

- translate app-owned UI strings
- do not translate raw backend error payloads or third-party library messages unless Sambee wraps them in its own copy
- decorative glyphs are fine when they are not the only user-facing label

## Common Failure Modes

- adding UI text without a translation key
- weakening typed-key enforcement with casts
- changing browser locale behavior without checking companion sync
- treating language preference and formatting preference as the same value
- using browser-default formatting instead of the shared locale-aware helpers

## Validation Expectations

The local test script and CI require complete, current catalogs in both apps.
Run the same check with:

```bash
node scripts/validate-localization.mjs --release
```

The check reports each missing or stale key. Use
`--translation-input <frontend|companion> <locale>` to get
the English source and fingerprint for each key that needs work. Runtime
fallback does not change when validation fails.

Biome lint checks JSX text and common display props, including `label` and
`helperText`, for literal UI text in both apps. Use translation keys for
app-owned text. The check excludes test fixtures
and browser-only Companion previews. For a non-translatable literal, add a
specific `biome-ignore lint/plugin` comment with the reason. The rule catches
common literals, not every way to construct UI text. Catalog validation checks
coverage and freshness, not translation quality.

The local test script and CI also run `node scripts/check-native-ui-literals.mjs`.
This check flags direct string literals in common native title, message, tray
tooltip, and menu-item calls. It also checks window title and tray tooltip
setters. It does not detect every way to construct UI
text. For a non-translatable literal, put a
`// localization-lint-ignore: <reason>` comment immediately before the call.

For routine localization changes, usually run:

```bash
cd frontend && npx tsc --noEmit && npm run lint
cd companion && npx tsc --noEmit && npm run lint
```

For higher-confidence UI changes, also run the relevant frontend or companion tests.

For browser-to-companion localization sync changes, also validate:

```bash
cd frontend && npm test -- src/services/__tests__/companionService.test.ts
cd companion && npm test -- src/i18n/__tests__/index.test.ts src/components/__tests__/Preferences.test.tsx
```
