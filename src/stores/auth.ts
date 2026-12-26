import { create } from "zustand"
import * as LocalAuthentication from "expo-local-authentication"
import * as SecureStore from "expo-secure-store"
import i18n from "../lib/i18n/config"

const AUTH_SETTINGS_KEY = "opencode_auth_settings"

interface AuthSettings {
  requireBiometric: boolean
  requireBiometricForMessages: boolean
}

interface AuthState {
  isAuthenticated: boolean
  isLoading: boolean
  hasBiometrics: boolean
  biometricType: LocalAuthentication.AuthenticationType | null
  settings: AuthSettings
  error: string | null

  // Actions
  initialize: () => Promise<void>
  authenticate: () => Promise<boolean>
  authenticateForMessage: () => Promise<boolean>
  updateSettings: (settings: Partial<AuthSettings>) => Promise<void>
  lock: () => void
}

const DEFAULT_SETTINGS: AuthSettings = {
  requireBiometric: false,
  requireBiometricForMessages: false,
}

export const useAuth = create<AuthState>((set, get) => ({
  isAuthenticated: false,
  isLoading: true,
  hasBiometrics: false,
  biometricType: null,
  settings: DEFAULT_SETTINGS,
  error: null,

  initialize: async () => {
    try {
      set({ isLoading: true, error: null })

      // These native/secure-store lookups are independent; run them together
      // so cold start waits one round-trip instead of four serial ones. The
      // biometric-type call is only meaningful with enrolled hardware, so its
      // failure is rethrown only when that answer is actually used.
      const typesP = LocalAuthentication.supportedAuthenticationTypesAsync().then(
        (types) => ({ ok: true as const, types }),
        (error: unknown) => ({ ok: false as const, error, types: [] as LocalAuthentication.AuthenticationType[] }),
      )
      const [hasHardware, isEnrolled, typesR, stored] = await Promise.all([
        LocalAuthentication.hasHardwareAsync(),
        LocalAuthentication.isEnrolledAsync(),
        typesP,
        SecureStore.getItemAsync(AUTH_SETTINGS_KEY),
      ])
      const hasBiometrics = hasHardware && isEnrolled
      if (hasBiometrics && !typesR.ok) throw typesR.error
      const biometricType: LocalAuthentication.AuthenticationType | null = hasBiometrics ? typesR.types[0] || null : null

      // Load settings
      const settings: AuthSettings = stored ? JSON.parse(stored) : DEFAULT_SETTINGS

      // If biometric is not required, auto-authenticate
      const isAuthenticated = !settings.requireBiometric

      set({
        hasBiometrics,
        biometricType,
        settings,
        isAuthenticated,
        isLoading: false,
      })
    } catch (error) {
      set({
        error: "errors.authInitFailed",
        isLoading: false,
        isAuthenticated: false,
      })
    }
  },

  authenticate: async () => {
    const { settings, hasBiometrics } = get()

    if (!settings.requireBiometric || !hasBiometrics) {
      set({ isAuthenticated: true })
      return true
    }

    try {
      const result = await LocalAuthentication.authenticateAsync({
        promptMessage: i18n.t("authGate.biometricPrompt"),
        fallbackLabel: i18n.t("authGate.biometricFallback"),
        disableDeviceFallback: false,
      })

      if (result.success) {
        set({ isAuthenticated: true, error: null })
        return true
      }

      set({ error: result.error || "errors.authFailed" })
      return false
    } catch (error) {
      set({ error: "errors.authError" })
      return false
    }
  },

  authenticateForMessage: async () => {
    const { settings, hasBiometrics, isAuthenticated } = get()

    if (!isAuthenticated) return false
    // The per-message lock is a sub-feature of the app-lock: only enforce it
    // when the parent "Require biometric to open" is also on. Otherwise, after
    // turning the parent off, the (now-disabled) messages toggle could stay
    // stuck ON and keep prompting on every send with no way to clear it.
    if (!settings.requireBiometric || !settings.requireBiometricForMessages || !hasBiometrics) return true

    try {
      const result = await LocalAuthentication.authenticateAsync({
        promptMessage: i18n.t("authGate.biometricSendPrompt"),
        fallbackLabel: i18n.t("authGate.biometricFallback"),
        disableDeviceFallback: false,
      })

      return result.success
    } catch {
      return false
    }
  },

  updateSettings: async (updates) => {
    const settings = { ...get().settings, ...updates }
    await SecureStore.setItemAsync(AUTH_SETTINGS_KEY, JSON.stringify(settings))
    set({ settings })
  },

  lock: () => {
    set({ isAuthenticated: false })
  },
}))
