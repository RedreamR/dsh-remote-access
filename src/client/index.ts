/**
 * dsh-remote-access browser half: registers the "Remote" settings section.
 * The section reads and writes through the plugin's own HTTP routes, because
 * external plugins are not part of DSH's apiproxy settings allowlist.
 */
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { RemoteSection, type RemoteSectionInjected } from './RemoteSection.tsx'
import { en, zh, type RemoteKey } from './locales.ts'

export const name = 'dsh-remote-access'

/** Settings namespace shared with the Host plugin. */
export const NS = 'dsh-remote-access'

/** Services required by this browser plugin. */
export const inject = ['slots', 'locale']

/**
 * Register the Remote settings section once the settings shell declares it.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-remote-access: copy dictionaries')

  const t = ctx.locale.bind(NS) as (key: RemoteKey) => string
  const injected = (): RemoteSectionInjected => ({ t })

  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'remote',
    order: 30,
    label: () => t('nav'),
    inject: injected,
  }, RemoteSection))
}
