/**
 * Minimal type declarations for DSH client platform modules.
 *
 * The real modules are provided by the DSH host at runtime and externalized by
 * tsdown. These declarations exist only so the plugin can type-check without
 * depending on unpublished @deepseek-ai packages.
 */

declare module '@deepseek-ai/dsh-client-runtime/client' {
  export interface ObservableSnapshot<T> {
    getSnapshot(): T
    subscribe(fn: () => void): () => void
  }

  export interface SnapshotStore<T> extends ObservableSnapshot<T> {
    update(mutator: (draft: T) => void): void
    set(next: T): void
  }

  export function createSnapshotStore<T>(
    init: T,
    opts?: { flush?: 'raf' | 'sync'; persist?: { name: string } },
  ): SnapshotStore<T>

  export interface SettingsScopeSnapshot<T> {
    status: 'loading' | 'ready' | 'unavailable'
    value: T | undefined
    base: unknown
    user: unknown
    revision: number | undefined
    writable: boolean
    mode: 'host' | 'memory'
  }

  export interface SettingsScopeSpec<T> {
    namespace: string
    decode?: (section: unknown) => T | undefined
  }

  export interface SettingsScope<T> {
    getSnapshot(): SettingsScopeSnapshot<T>
    subscribe(listener: () => void): () => void
    set(field: string, value: unknown): Promise<void>
    unset(field: string): Promise<void>
  }

  export interface ClientContext {
    effect(effect: unknown, name?: string): void
    get<T = unknown>(key: string): T | undefined
    on(event: string, listener: (...args: any[]) => void): () => void
    locale: {
      register(ns: string, dict: Record<string, Record<string, string>>): () => void
      bind(ns: string): (key: string) => string
    }
    slots: {
      inject(name: string, callback: () => unknown): void
      register(options: unknown, component: unknown): () => void
    }
    settingsScope: {
      bind<T>(spec: SettingsScopeSpec<T>): SettingsScope<T>
    }
    remote: {
      $on(event: string, listener: (...args: any[]) => void): () => void
    }
    connection: unknown
  }
}

declare module '@deepseek-ai/dsh-client-web-react' {
  export type SnapshotSelectorHook<T> = <S>(
    selector: (state: T) => S,
    equalityFn?: (a: S, b: S) => boolean,
  ) => S

  export function bindSnapshotSelector<T>(
    source: { getSnapshot(): T; subscribe(fn: () => void): () => void },
  ): SnapshotSelectorHook<T>
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {}
}

declare module '@deepseek-ai/dsh-client-ui-settings/client' {}

declare module '@deepseek-ai/dsh-client-locale/client' {}

declare module '@deepseek-ai/dsh-api-remotes/client' {}

declare module '@deepseek-ai/dsh-settings/types' {}
