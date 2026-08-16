import { useEffect, useState, type ReactNode } from 'react'
import type { en } from './locales.ts'
import styles from './RemoteSection.module.css'

/** Remote gateway settings edited by the UI. */
export interface RemoteSettingsView {
  enabled: boolean
  remotePort: number
  password: string
  passwordConfigured: boolean
  enableCaptcha: boolean
  maxAttemptsPerDay: number
  maxAttemptsPer5h: number
}

/** Injected dependencies of the Remote settings section. */
export interface RemoteSectionInjected {
  t: (key: keyof typeof en) => string
}

/** Props delivered by the settings section slot outlet. */
export type RemoteSectionProps = Partial<RemoteSectionInjected>

const SETTINGS_URL = '/plugins/dsh-remote-access/settings'

/**
 * Render the Remote settings section.
 * @param props - slot-delivered injected dependencies.
 * @returns the section, or null while the shell has not injected yet.
 */
export function RemoteSection(props: RemoteSectionProps): ReactNode {
  const { t } = props
  if (!t) return null
  return <Loaded t={t} />
}

function Loaded({ t }: RemoteSectionInjected): ReactNode {
  const [settings, setSettings] = useState<RemoteSettingsView | undefined>(undefined)
  const [loadError, setLoadError] = useState(false)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState<'saved' | 'error' | undefined>(undefined)

  useEffect(() => {
    let cancelled = false
    void fetch(SETTINGS_URL)
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
        return await response.json() as RemoteSettingsView
      })
      .then((value) => {
        if (!cancelled) {
          setSettings(value)
          setLoadError(false)
        }
      })
      .catch(() => {
        if (!cancelled) setLoadError(true)
      })
    return () => { cancelled = true }
  }, [])

  if (loadError) {
    return (
      <div className={styles.section}>
        <p className={styles.error}>{t('unavailable')}</p>
      </div>
    )
  }
  if (settings === undefined) {
    return (
      <div className={styles.section}>
        <p className={styles.muted}>{t('loading')}</p>
      </div>
    )
  }

  const invalid = (settings.enabled && !settings.passwordConfigured && settings.password.trim() === '')
    || settings.maxAttemptsPerDay < 1
    || settings.maxAttemptsPer5h < 1

  const save = (): void => {
    if (invalid) return
    setSaving(true)
    setMessage(undefined)
    void fetch(SETTINGS_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(settings),
    })
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
      })
      .then(() => { setMessage('saved') })
      .catch(() => { setMessage('error') })
      .finally(() => { setSaving(false) })
  }

  return (
    <div className={styles.section}>
      <h2 className={styles.title}>{t('title')}</h2>
      <p className={styles.intro}>{t('intro')}</p>

      <label className={styles.field}>
        <span className={styles.fieldLabel}>{t('enabled')}</span>
        <input
          type="checkbox"
          checked={settings.enabled}
          onChange={(event) => { setSettings({ ...settings, enabled: event.target.checked }); setMessage(undefined) }}
        />
        <span className={styles.hint}>{t('enabledHint')}</span>
      </label>

      <label className={styles.field}>
        <span className={styles.fieldLabel}>{t('remotePort')}</span>
        <input
          className={styles.input}
          type="number"
          min={1}
          max={65535}
          value={settings.remotePort}
          onChange={(event) => { setSettings({ ...settings, remotePort: Number(event.target.value) }); setMessage(undefined) }}
        />
        <span className={styles.hint}>{t('remotePortHint')}</span>
      </label>

      <label className={styles.field}>
        <span className={styles.fieldLabel}>{t('password')}</span>
        <input
          className={styles.input}
          type="password"
          value={settings.password}
          placeholder={settings.passwordConfigured ? t('passwordPlaceholder') : t('passwordRequired')}
          onChange={(event) => { setSettings({ ...settings, password: event.target.value }); setMessage(undefined) }}
        />
        <span className={styles.hint}>{settings.passwordConfigured ? t('passwordKeepHint') : t('passwordHint')}</span>
      </label>

      <label className={styles.field}>
        <span className={styles.fieldLabel}>{t('enableCaptcha')}</span>
        <input
          type="checkbox"
          checked={settings.enableCaptcha}
          onChange={(event) => { setSettings({ ...settings, enableCaptcha: event.target.checked }); setMessage(undefined) }}
        />
        <span className={styles.hint}>{t('enableCaptchaHint')}</span>
      </label>

      <label className={styles.field}>
        <span className={styles.fieldLabel}>{t('maxAttemptsPerDay')}</span>
        <input
          className={styles.input}
          type="number"
          min={1}
          value={settings.maxAttemptsPerDay}
          onChange={(event) => { setSettings({ ...settings, maxAttemptsPerDay: Number(event.target.value) }); setMessage(undefined) }}
        />
        <span className={styles.hint}>{t('maxAttemptsPerDayHint')}</span>
      </label>

      <label className={styles.field}>
        <span className={styles.fieldLabel}>{t('maxAttemptsPer5h')}</span>
        <input
          className={styles.input}
          type="number"
          min={1}
          value={settings.maxAttemptsPer5h}
          onChange={(event) => { setSettings({ ...settings, maxAttemptsPer5h: Number(event.target.value) }); setMessage(undefined) }}
        />
        <span className={styles.hint}>{t('maxAttemptsPer5hHint')}</span>
      </label>

      {invalid ? <p className={styles.error}>{t('invalidSettings')}</p> : null}
      {message === 'saved' ? <p className={styles.saved} role="status">{t('saved')}</p> : null}
      {message === 'error' ? <p className={styles.error} role="alert">{t('error')}</p> : null}

      <div className={styles.actions}>
        <button
          type="button"
          className={styles.primaryButton}
          disabled={saving || invalid}
          onClick={save}
        >
          {saving ? t('saving') : t('save')}
        </button>
      </div>
    </div>
  )
}
