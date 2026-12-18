// Runtime checks for a quiz's schema JSON (the shape is defined in lib/quiz-logic.ts).
//
// Used by the Claude connector (lib/mcp) before it saves anything, and by `npm run check:quizzes`
// to scan every quiz in the database. Pure functions, no server-only imports.
//
// ADDING A NEW QUIZ FEATURE? The key lists below are checked against the TypeScript types at
// compile time: add a field to QuizSchema / QuizStep / QuizOption / ClientTheme (etc.) and
// `npx tsc --noEmit` (and `next build`) fails until the field is listed here too. That is
// deliberate: it stops the connector from silently rejecting or mangling the new feature.

import type { QuizSchema, QuizStep, QuizOption, DisqualifyAction, RedirectParam } from './quiz-logic'
import type { ClientTheme } from './theme'

// ---------------------------------------------------------------------------------------------
// Compile-time guards: each list must name exactly the keys of its type.
// ---------------------------------------------------------------------------------------------
type Exact<A, B> = [Exclude<A, B>] extends [never] ? ([Exclude<B, A>] extends [never] ? true : false) : false
type Assert<T extends true> = T

type ContactField = Extract<QuizStep, { type: 'contact_fields' }>['fields'][number]
type EndScreen = QuizSchema['endScreen']
type DisqualifyKeys = DisqualifyAction extends infer D ? (D extends unknown ? keyof D : never) : never

export const QUIZ_KEYS = [
  'headline',
  'subheadline',
  'showHeadline',
  'showQuestionNumber',
  'steps',
  'disqualifyAction',
  'endScreen',
  'trustLine',
  'themeOverride',
  'trackingCode',
] as const
export const STEP_TYPES = ['single_select', 'multi_select', 'text_input', 'contact_fields'] as const
export const STEP_KEYS = {
  single_select: ['id', 'type', 'question', 'options'],
  multi_select: ['id', 'type', 'question', 'options', 'buttonText'],
  text_input: ['id', 'type', 'question', 'inputType', 'required', 'buttonText'],
  contact_fields: ['id', 'type', 'heading', 'buttonText', 'fields'],
} as const
export const OPTION_KEYS = ['label', 'value', 'description', 'icon', 'disqualify'] as const
export const CONTACT_FIELD_KEYS = ['name', 'label', 'type', 'required'] as const
export const END_SCREEN_KEYS = ['heading', 'subheading', 'redirectUrl', 'redirectParams'] as const
export const REDIRECT_PARAM_KEYS = ['key', 'source', 'value'] as const
export const DISQUALIFY_KEYS = ['mode', 'message', 'redirectUrl'] as const
export const THEME_KEYS = [
  'primary',
  'secondary',
  'font',
  'radius',
  'logoUrl',
  'progressColor',
  'progressTrackColor',
  'questionColor',
  'errorColor',
  'pageBackground',
  'cardBackground',
  'fieldBackground',
  'buttonColor',
  'textColor',
  'fontSize',
  'fieldBorderColor',
  'fieldBorderWidth',
  'buttonBorderColor',
  'buttonBorderWidth',
  'hoverColor',
  'hoverTextColor',
  'cardShadow',
] as const
/** Theme keys whose value is a number of pixels, stored as a string (e.g. "20"). */
const NUMERIC_THEME_KEYS: readonly ThemeKey[] = ['radius', 'fontSize', 'fieldBorderWidth', 'buttonBorderWidth']

export type ThemeKey = (typeof THEME_KEYS)[number]
type StepOf<K extends QuizStep['type']> = Extract<QuizStep, { type: K }>

/* eslint-disable @typescript-eslint/no-unused-vars */
type _QuizKeys = Assert<Exact<keyof QuizSchema, (typeof QUIZ_KEYS)[number]>>
type _StepTypes = Assert<Exact<QuizStep['type'], (typeof STEP_TYPES)[number]>>
type _Single = Assert<Exact<keyof StepOf<'single_select'>, (typeof STEP_KEYS)['single_select'][number]>>
type _Multi = Assert<Exact<keyof StepOf<'multi_select'>, (typeof STEP_KEYS)['multi_select'][number]>>
type _Text = Assert<Exact<keyof StepOf<'text_input'>, (typeof STEP_KEYS)['text_input'][number]>>
type _Contact = Assert<Exact<keyof StepOf<'contact_fields'>, (typeof STEP_KEYS)['contact_fields'][number]>>
type _Option = Assert<Exact<keyof QuizOption, (typeof OPTION_KEYS)[number]>>
type _Field = Assert<Exact<keyof ContactField, (typeof CONTACT_FIELD_KEYS)[number]>>
type _End = Assert<Exact<keyof EndScreen, (typeof END_SCREEN_KEYS)[number]>>
type _Param = Assert<Exact<keyof RedirectParam, (typeof REDIRECT_PARAM_KEYS)[number]>>
type _Dq = Assert<Exact<DisqualifyKeys, (typeof DISQUALIFY_KEYS)[number]>>
type _Theme = Assert<Exact<keyof ClientTheme, ThemeKey>>
/* eslint-enable @typescript-eslint/no-unused-vars */

// ---------------------------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------------------------
export type Issues = { errors: string[]; warnings: string[] }

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const TOKEN_RE = /^[\w-]+$/ // what {{key}} redirect placeholders can reference (lib/quiz-logic.ts)

/** True for an absolute http(s) URL. {{placeholders}} are allowed anywhere in it. */
export function isHttpUrl(url: string): boolean {
  try {
    const u = new URL(url.replace(/\{\{\s*[\w-]+\s*\}\}/g, 'x'))
    return u.protocol === 'https:' || u.protocol === 'http:'
  } catch {
    return false
  }
}

/** Every key a submission's `answers` object can hold: select/text step ids + contact field names. */
export function answerKeys(schema: unknown): string[] {
  if (!isObj(schema) || !Array.isArray(schema.steps)) return []
  const keys: string[] = []
  for (const step of schema.steps) {
    if (!isObj(step)) continue
    if (step.type === 'contact_fields') {
      if (Array.isArray(step.fields)) for (const f of step.fields) if (isObj(f) && typeof f.name === 'string') keys.push(f.name)
    } else if (typeof step.id === 'string') keys.push(step.id)
  }
  return keys
}

/**
 * Checks a whole quiz schema. `errors` are things that would break the public quiz or lose leads;
 * `warnings` are worth telling the person but don't stop a save. Messages are stable strings with
 * a path, so two runs can be compared (see checkChange).
 */
export function validateQuizSchema(input: unknown): Issues {
  const errors: string[] = []
  const warnings: string[] = []
  const err = (m: string) => errors.push(m)
  const warn = (m: string) => warnings.push(m)

  if (!isObj(input)) return { errors: ['schema: must be a JSON object'], warnings }
  const s = input

  const unknownKeys = (obj: Obj, known: readonly string[], path: string, asError: boolean) => {
    for (const k of Object.keys(obj)) {
      if (known.includes(k)) continue
      const m = `${path}.${k}: unknown setting (known: ${known.join(', ')})`
      if (asError) err(m)
      else warn(`${m} — the quiz ignores it`)
    }
  }
  const optString = (obj: Obj, key: string, path: string) => {
    if (obj[key] !== undefined && typeof obj[key] !== 'string') err(`${path}.${key}: must be text`)
  }
  const optBool = (obj: Obj, key: string, path: string) => {
    if (obj[key] !== undefined && typeof obj[key] !== 'boolean') err(`${path}.${key}: must be true or false`)
  }
  const reqString = (obj: Obj, key: string, path: string) => {
    if (typeof obj[key] !== 'string' || !(obj[key] as string).trim()) err(`${path}.${key}: required, must be non-empty text`)
  }

  // A warning here: older quizzes can hold settings from earlier Quiz OS versions (e.g. an empty
  // `disqualify: []`) that the quiz page ignores. checkChange blocks adding NEW unknown settings.
  unknownKeys(s, QUIZ_KEYS, 'quiz', false)
  reqString(s, 'headline', 'quiz')
  optString(s, 'subheadline', 'quiz')
  optString(s, 'trustLine', 'quiz')
  optString(s, 'trackingCode', 'quiz')
  optBool(s, 'showHeadline', 'quiz')
  optBool(s, 'showQuestionNumber', 'quiz')

  // --- steps ---
  const seenStepIds = new Set<string>()
  const seenAnswerKeys = new Map<string, string>() // key -> where it was first used
  const claimAnswerKey = (key: string, where: string) => {
    const prev = seenAnswerKeys.get(key)
    if (prev) err(`${where}: "${key}" is already used by ${prev} — answers would overwrite each other`)
    else seenAnswerKeys.set(key, where)
  }
  let contactSteps = 0
  let collectsContact = false

  if (!Array.isArray(s.steps) || s.steps.length === 0) {
    err('quiz.steps: required, must be a list with at least one step')
  } else {
    s.steps.forEach((step, i) => {
      const p = `steps[${i}]`
      if (!isObj(step)) return err(`${p}: must be an object`)
      const type = step.type as string
      if (!(STEP_TYPES as readonly string[]).includes(type)) {
        return err(`${p}.type: "${String(type)}" is not a step type (use one of: ${STEP_TYPES.join(', ')})`)
      }
      unknownKeys(step, STEP_KEYS[type as QuizStep['type']], p, false)

      if (typeof step.id !== 'string' || !step.id.trim()) err(`${p}.id: required, must be non-empty text`)
      else {
        if (seenStepIds.has(step.id)) err(`${p}.id: "${step.id}" is used by another step`)
        seenStepIds.add(step.id)
        if (!TOKEN_RE.test(step.id)) warn(`${p}.id: "${step.id}" has characters other than letters, numbers, _ and - so it can't be used as a {{placeholder}} in redirect URLs`)
      }
      optString(step, 'buttonText', p)

      switch (type as QuizStep['type']) {
        case 'single_select':
        case 'multi_select': {
          reqString(step, 'question', p)
          if (typeof step.id === 'string') claimAnswerKey(step.id, `${p} (${type})`)
          if (!Array.isArray(step.options) || step.options.length === 0) {
            err(`${p}.options: required, must be a list with at least one option`)
            break
          }
          if (step.options.length === 1) warn(`${p}.options: only one option — the visitor has no real choice`)
          const values = new Set<string>()
          let disqualifying = 0
          step.options.forEach((o, j) => {
            const op = `${p}.options[${j}]`
            if (!isObj(o)) return err(`${op}: must be an object`)
            unknownKeys(o, OPTION_KEYS, op, false)
            reqString(o, 'label', op)
            if (typeof o.value !== 'string' || !o.value.trim()) err(`${op}.value: required, must be non-empty text`)
            else {
              if (values.has(o.value)) err(`${op}.value: "${o.value}" is used by another option in this step`)
              values.add(o.value)
            }
            optString(o, 'description', op)
            optString(o, 'icon', op)
            if (o.disqualify !== undefined && o.disqualify !== true && o.disqualify !== false && o.disqualify !== 'soft') {
              err(`${op}.disqualify: must be true (hard), "soft", or false`)
            }
            if (o.disqualify === true || o.disqualify === 'soft') disqualifying++
          })
          if (disqualifying > 0 && disqualifying === step.options.length) {
            warn(`${p}: every option disqualifies — nobody can qualify past this question`)
          }
          break
        }
        case 'text_input': {
          reqString(step, 'question', p)
          if (typeof step.id === 'string') claimAnswerKey(step.id, `${p} (text_input)`)
          if (!['text', 'email', 'tel'].includes(step.inputType as string)) err(`${p}.inputType: must be "text", "email" or "tel"`)
          if (step.inputType === 'email' || step.inputType === 'tel') collectsContact = true
          optBool(step, 'required', p)
          break
        }
        case 'contact_fields': {
          contactSteps++
          optString(step, 'heading', p)
          if (i !== (s.steps as unknown[]).length - 1) {
            err(`${p}: the contact form submits the lead, so it must be the last step (steps after it would never show)`)
          }
          if (!Array.isArray(step.fields) || step.fields.length === 0) {
            err(`${p}.fields: required, must be a list with at least one field`)
            break
          }
          step.fields.forEach((f, j) => {
            const fp = `${p}.fields[${j}]`
            if (!isObj(f)) return err(`${fp}: must be an object`)
            unknownKeys(f, CONTACT_FIELD_KEYS, fp, false)
            reqString(f, 'label', fp)
            if (typeof f.name !== 'string' || !f.name.trim()) err(`${fp}.name: required, must be non-empty text`)
            else {
              claimAnswerKey(f.name, `${fp} (contact field)`)
              if (!TOKEN_RE.test(f.name)) warn(`${fp}.name: "${f.name}" has characters other than letters, numbers, _ and - so it can't be used as a {{placeholder}}`)
            }
            if (!['text', 'email', 'tel'].includes(f.type as string)) err(`${fp}.type: must be "text", "email" or "tel"`)
            if ((f.type === 'email' || f.type === 'tel') && f.required !== false) collectsContact = true
            optBool(f, 'required', fp)
          })
          break
        }
      }
    })

    if (contactSteps === 0) err('quiz.steps: needs a contact_fields step at the end — it is the only step that submits the lead')
    if (contactSteps > 1) err('quiz.steps: only one contact_fields step is allowed (the first one would submit early)')
    if (!collectsContact) warn('quiz.steps: no required field is set to type email or tel, so contact details are not format-checked (a phone asked as plain text still arrives)')
  }

  // --- disqualify action ---
  if (s.disqualifyAction !== undefined) {
    const d = s.disqualifyAction
    if (!isObj(d)) err('quiz.disqualifyAction: must be an object')
    else {
      unknownKeys(d, DISQUALIFY_KEYS, 'quiz.disqualifyAction', false)
      if (d.mode === 'message') optString(d, 'message', 'quiz.disqualifyAction')
      else if (d.mode === 'redirect') {
        if (typeof d.redirectUrl !== 'string' || !isHttpUrl(d.redirectUrl)) {
          err('quiz.disqualifyAction.redirectUrl: must be a full http(s) URL')
        }
      } else err('quiz.disqualifyAction.mode: must be "message" or "redirect"')
    }
  }

  // --- end screen ---
  if (!isObj(s.endScreen)) err('quiz.endScreen: required, must be an object with a heading')
  else {
    const e = s.endScreen
    unknownKeys(e, END_SCREEN_KEYS, 'quiz.endScreen', false)
    if (typeof e.heading !== 'string') err('quiz.endScreen.heading: required, must be text')
    optString(e, 'subheading', 'quiz.endScreen')
    if (e.redirectUrl !== undefined && e.redirectUrl !== '') {
      if (typeof e.redirectUrl !== 'string' || !isHttpUrl(e.redirectUrl)) err('quiz.endScreen.redirectUrl: must be a full http(s) URL ({{placeholders}} allowed)')
      else {
        for (const m of e.redirectUrl.matchAll(/\{\{\s*([\w-]+)\s*\}\}/g)) {
          if (!seenAnswerKeys.has(m[1])) warn(`quiz.endScreen.redirectUrl: {{${m[1]}}} is not an answer key (fine if it is a URL tracking param like utm_source; otherwise it will be empty)`)
        }
      }
    }
    if (e.redirectParams !== undefined) {
      if (!Array.isArray(e.redirectParams)) err('quiz.endScreen.redirectParams: must be a list')
      else
        e.redirectParams.forEach((rp, k) => {
          const rpp = `quiz.endScreen.redirectParams[${k}]`
          if (!isObj(rp)) return err(`${rpp}: must be an object`)
          unknownKeys(rp, REDIRECT_PARAM_KEYS, rpp, false)
          if (typeof rp.key !== 'string') err(`${rpp}.key: must be text`)
          if (rp.source !== 'field' && rp.source !== 'fixed') err(`${rpp}.source: must be "field" or "fixed"`)
          if (typeof rp.value !== 'string') err(`${rpp}.value: must be text`)
          else if (rp.source === 'field' && !seenAnswerKeys.has(rp.value)) warn(`${rpp}.value: "${rp.value}" is not an answer key, so it will be empty`)
        })
    }
  }

  // --- per-quiz theme override ---
  if (s.themeOverride !== undefined) {
    const issues = validateTheme(s.themeOverride, 'quiz.themeOverride', false)
    errors.push(...issues.errors)
    warnings.push(...issues.warnings)
  }

  return { errors, warnings }
}

/** Checks a theme object. `full` = a client's base theme (primary/secondary required). */
export function validateTheme(input: unknown, path: string, full: boolean): Issues {
  const errors: string[] = []
  const warnings: string[] = []
  if (!isObj(input)) return { errors: [`${path}: must be an object`], warnings }
  for (const [k, v] of Object.entries(input)) {
    if (!(THEME_KEYS as readonly string[]).includes(k)) {
      errors.push(`${path}.${k}: unknown theme setting (known: ${THEME_KEYS.join(', ')})`)
      continue
    }
    if (v === undefined || v === null) continue
    if (typeof v !== 'string') {
      errors.push(`${path}.${k}: must be text, e.g. "#1a2b3c" or "16"`)
      continue
    }
    if (v === '') continue // blank = fall back to the client's / default value
    if (NUMERIC_THEME_KEYS.includes(k as ThemeKey) && !/^\d+(\.\d+)?$/.test(v)) errors.push(`${path}.${k}: must be a number of pixels as text, e.g. "16"`)
    if (k === 'logoUrl' && !isHttpUrl(v)) errors.push(`${path}.logoUrl: must be a full http(s) URL`)
    if (k === 'cardShadow' && v !== 'on' && v !== 'off') errors.push(`${path}.cardShadow: must be "on" or "off"`)
    if (/[;{}<>]/.test(v)) errors.push(`${path}.${k}: must not contain ; { } < or >`)
  }
  if (full) {
    for (const k of ['primary', 'secondary'] as const) {
      if (typeof input[k] !== 'string' || !(input[k] as string).trim()) errors.push(`${path}.${k}: required`)
    }
  }
  return { errors, warnings }
}

/**
 * Validates `next`, but only blocks on problems this change introduces. A problem the quiz already
 * had before (`prev`) is reported as a warning instead, so an old quiz with a quirk the builder
 * allowed can still be edited — nothing that already works gets locked out.
 */
export function checkChange(prev: unknown | null, next: unknown): Issues {
  const after = validateQuizSchema(next)
  // Settings Claude adds must be known ones (catches typos like "headlne"); ones the quiz already
  // had stay as warnings from validateQuizSchema.
  const prevKeys = isObj(prev) ? Object.keys(prev) : []
  const added = isObj(next) ? Object.keys(next).filter((k) => !prevKeys.includes(k) && !(QUIZ_KEYS as readonly string[]).includes(k)) : []
  const newUnknown = added.map((k) => `quiz.${k}: unknown setting (known: ${QUIZ_KEYS.join(', ')})`)
  const warnings = after.warnings.filter((w) => !added.some((k) => w.startsWith(`quiz.${k}: unknown setting`)))
  if (prev === null) return { errors: [...newUnknown, ...after.errors], warnings }
  const before = new Set(validateQuizSchema(prev).errors)
  const errors: string[] = [...newUnknown]
  for (const e of after.errors) {
    if (before.has(e)) warnings.push(`(already in this quiz before, not blocking) ${e}`)
    else errors.push(e)
  }
  return { errors, warnings }
}

// ---------------------------------------------------------------------------------------------
// Normalising input from Claude: fill in ids/values it left out, so it can write
// { "question": "...", "options": [{ "label": "Yes" }] } without inventing keys.
// ---------------------------------------------------------------------------------------------
const toKey = (label: string, fallback: string) =>
  label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40) || fallback

function unique(base: string, taken: Set<string>): string {
  let v = base
  for (let n = 2; taken.has(v); n++) v = `${base}_${n}`
  taken.add(v)
  return v
}

/** Returns a copy with missing step ids, option values and contact field names filled in. */
export function fillMissingIds(input: unknown): { schema: unknown; notes: string[] } {
  if (!isObj(input) || !Array.isArray(input.steps)) return { schema: input, notes: [] }
  const schema = structuredClone(input) as Obj
  const steps = schema.steps as unknown[]
  const notes: string[] = []
  const takenIds = new Set<string>()
  const takenNames = new Set<string>()
  for (const st of steps) {
    if (!isObj(st)) continue
    if (typeof st.id === 'string' && st.id) takenIds.add(st.id)
    if (Array.isArray(st.fields)) for (const f of st.fields) if (isObj(f) && typeof f.name === 'string' && f.name) takenNames.add(f.name)
  }
  steps.forEach((st, i) => {
    if (!isObj(st)) return
    if (typeof st.id !== 'string' || !st.id) {
      st.id = unique(st.type === 'contact_fields' ? 'contact' : `q${i + 1}`, new Set([...takenIds, ...takenNames]))
      takenIds.add(st.id as string)
      notes.push(`steps[${i}].id set to "${st.id}"`)
    }
    if (Array.isArray(st.options)) {
      const taken = new Set<string>()
      for (const o of st.options) if (isObj(o) && typeof o.value === 'string' && o.value) taken.add(o.value)
      st.options.forEach((o, j) => {
        if (!isObj(o) || (typeof o.value === 'string' && o.value)) return
        o.value = unique(toKey(String(o.label ?? ''), `option_${j + 1}`), taken)
        notes.push(`steps[${i}].options[${j}].value set to "${o.value}"`)
      })
    }
    if (Array.isArray(st.fields)) {
      st.fields.forEach((f, j) => {
        if (!isObj(f) || (typeof f.name === 'string' && f.name)) return
        f.name = unique(toKey(String(f.label ?? ''), `field_${j + 1}`), new Set([...takenNames, ...takenIds]))
        takenNames.add(f.name as string)
        notes.push(`steps[${i}].fields[${j}].name set to "${f.name}"`)
      })
    }
  })
  return { schema, notes }
}
