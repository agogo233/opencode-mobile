import { useCallback, useEffect, useState } from "react"
import {
  View,
  Text,
  ScrollView,
  TouchableOpacity,
  Switch,
  StyleSheet,
  useColorScheme,
  Linking,
  Alert,
  Modal,
  Pressable,
} from "react-native"
import { Ionicons } from "@expo/vector-icons"
import { useTranslation } from "react-i18next"
import { router } from "expo-router"
import { useAuth } from "../../src/stores/auth"
import { useSettings } from "../../src/stores/settings"
import { useTailscale } from "../../src/stores/tailscale"
import { tailscaleNative } from "../../src/lib/tailscale"
import {
  categories,
  categoryMeta,
  setup as setupNotifications,
  granted as notificationsGranted,
} from "../../src/lib/notifications"
import type { Category } from "../../src/lib/notifications"
import { PRIVACY_POLICY_URL } from "../../src/lib/links"
import appJson from "../../app.json"
import type { LocalePreference } from "../../src/lib/i18n/locale-resolve"
import type { ChatDisplayMode } from "../../src/lib/settings-merge"

const CHAT_DISPLAY_MODES: ChatDisplayMode[] = ["full", "compact", "messages"]

// app.json is the single source of the user-visible version (package.json/gradle
// are kept in parity by `npm run check:versions`).
const CURRENT_VERSION = (appJson as { expo?: { version?: string } }).expo?.version ?? "unknown"

function SettingRow({
  icon,
  label,
  description,
  isDark,
  right,
  onPress,
}: {
  icon: keyof typeof Ionicons.glyphMap
  label: string
  description?: string
  isDark: boolean
  right?: React.ReactNode
  onPress?: () => void
}) {
  const content = (
    <View style={[styles.settingRow, isDark && styles.settingRowDark]}>
      <View style={[styles.settingIcon, isDark && styles.settingIconDark]}>
        <Ionicons name={icon} size={22} color={isDark ? "#ffffff" : "#0a0a0a"} />
      </View>
      <View style={styles.settingContent}>
        <Text style={[styles.settingLabel, isDark && styles.textDark]}>{label}</Text>
        {description && <Text style={[styles.settingDescription, isDark && styles.metaDark]}>{description}</Text>}
      </View>
      {right}
    </View>
  )

  if (onPress) {
    return <TouchableOpacity onPress={onPress}>{content}</TouchableOpacity>
  }

  return content
}

function SettingSection({ title, children, isDark }: { title: string; children: React.ReactNode; isDark: boolean }) {
  return (
    <View style={styles.section}>
      <Text style={[styles.sectionTitle, isDark && styles.sectionTitleDark]}>{title}</Text>
      <View style={[styles.sectionContent, isDark && styles.sectionContentDark]}>{children}</View>
    </View>
  )
}

export default function SettingsScreen() {
  const colorScheme = useColorScheme()
  const isDark = colorScheme === "dark"
  const { t } = useTranslation()

  const { settings, hasBiometrics, updateSettings, lock } = useAuth()
  const {
    notifications,
    setNotification,
    locale,
    setLocale,
    chatDisplayMode,
    setChatDisplayMode,
    showMessageTimestamps,
    setShowMessageTimestamps,
  } = useSettings()
  const tailscale = useTailscale()
  const [chatDisplayPickerOpen, setChatDisplayPickerOpen] = useState(false)
  const [osGranted, setOsGranted] = useState<boolean | null>(null)

  // One status refresh so the Tailscale subtitle is current; the store also
  // updates itself whenever the app uses a tailscale connection.
  useEffect(() => {
    tailscale.refresh()
  }, [])

  // Check OS permission state on first toggle attempt
  const handleToggle = useCallback(
    async (category: Category, enabled: boolean) => {
      if (enabled) {
        const ok = await setupNotifications()
        setOsGranted(ok)
        if (!ok) {
          Alert.alert(t("settings.alerts.notificationsDisabledTitle"), t("settings.alerts.notificationsDisabledMessage"))
          return
        }
      }
      setNotification(category, enabled)
    },
    [setNotification, t],
  )

  // Lazy-check OS permission for status display. This is a side effect, so it
  // must live in an effect (not the render body): a render-phase fire-and-
  // forget promise is a React-rule violation that also re-runs on every
  // render while osGranted is still null.
  useEffect(() => {
    if (osGranted !== null) return
    notificationsGranted()
      .then(setOsGranted)
      .catch(() => setOsGranted(false))
  }, [osGranted])

  const localeLabels: Record<LocalePreference, string> = {
    system: t("settings.language.system"),
    en: t("settings.language.en"),
    "zh-Hans": t("settings.language.zhHans"),
    ru: t("settings.language.ru"),
    ja: t("settings.language.ja"),
    ar: t("settings.language.ar"),
  }

  const handleLanguagePress = useCallback(() => {
    Alert.alert(t("settings.language.title"), undefined, [
      { text: localeLabels.system, onPress: () => setLocale("system") },
      { text: localeLabels.en, onPress: () => setLocale("en") },
      { text: localeLabels["zh-Hans"], onPress: () => setLocale("zh-Hans") },
      { text: localeLabels.ru, onPress: () => setLocale("ru") },
      { text: localeLabels.ja, onPress: () => setLocale("ja") },
      { text: localeLabels.ar, onPress: () => setLocale("ar") },
      { text: t("common.cancel"), style: "cancel" },
    ])
  }, [t, setLocale, localeLabels])

  const tsConfigured = tailscale.authKey.trim() !== "" || tailscale.controlUrl.trim() !== ""
  const tsSubtitle = !tailscaleNative()
    ? t("settings.tailscale.unavailable")
    : !tsConfigured
      ? t("settings.tailscale.subtitleIdle")
      : tailscale.phase === "connected"
        ? t("settings.tailscale.subtitleRunning", { ip: tailscale.ipv4 || tailscale.ipv6 || "—" })
        : tailscale.phase === "connecting"
          ? t("settings.tailscale.subtitleConnecting")
          : tailscale.phase === "error"
            ? t("settings.tailscale.subtitleError")
            : t("settings.tailscale.subtitleOff")

  const handleTailscaleToggle = useCallback(
    (enabled: boolean) => {
      if (!enabled) {
        tailscale.stop()
        return
      }
      if (!tsConfigured) {
        Alert.alert(
          t("connection.shared.alerts.tailscaleConfigTitle"),
          t("connection.shared.alerts.tailscaleConfigMessage"),
          [
            { text: t("common.cancel"), style: "cancel" },
            { text: t("settings.tailscale.openSettings"), onPress: () => router.push("/settings/tailscale") },
          ],
        )
        return
      }
      tailscale.start()
    },
    [tailscale, tsConfigured, t],
  )

  const chatDisplayLabels: Record<ChatDisplayMode, { label: string; description: string }> = {
    full: {
      label: t("settings.chat.display.modes.full.label"),
      description: t("settings.chat.display.modes.full.description"),
    },
    compact: {
      label: t("settings.chat.display.modes.compact.label"),
      description: t("settings.chat.display.modes.compact.description"),
    },
    messages: {
      label: t("settings.chat.display.modes.messages.label"),
      description: t("settings.chat.display.modes.messages.description"),
    },
  }

  return (
    <ScrollView style={[styles.container, isDark && styles.containerDark]} contentContainerStyle={styles.content}>
      <SettingSection title={t("settings.sections.chat")} isDark={isDark}>
        <SettingRow
          icon="chatbubbles"
          label={t("settings.chat.display.label")}
          description={t("settings.chat.display.description")}
          isDark={isDark}
          onPress={() => setChatDisplayPickerOpen(true)}
          right={
            <View style={styles.valueWithChevron}>
              <Text style={[styles.valueText, isDark && styles.metaDark]} testID="chat-display-value">
                {chatDisplayLabels[chatDisplayMode].label}
              </Text>
              <Ionicons name="chevron-forward" size={20} color={isDark ? "#666666" : "#999999"} />
            </View>
          }
        />
      </SettingSection>

      <SettingSection title={t("settings.sections.security")} isDark={isDark}>
        <SettingRow
          icon="finger-print"
          label={t("settings.security.biometricOpen.label")}
          description={
            hasBiometrics
              ? t("settings.security.biometricOpen.descriptionEnabled")
              : t("settings.security.biometricOpen.descriptionUnavailable")
          }
          isDark={isDark}
          right={
            <Switch
              value={settings.requireBiometric}
              onValueChange={(value) => updateSettings({ requireBiometric: value })}
              disabled={!hasBiometrics}
              trackColor={{ false: "#767577", true: "#22c55e" }}
            />
          }
        />
        <SettingRow
          icon="lock-closed"
          label={t("settings.security.biometricSend.label")}
          description={t("settings.security.biometricSend.description")}
          isDark={isDark}
          right={
            <Switch
              value={settings.requireBiometricForMessages}
              onValueChange={(value) => updateSettings({ requireBiometricForMessages: value })}
              disabled={!hasBiometrics || !settings.requireBiometric}
              trackColor={{ false: "#767577", true: "#22c55e" }}
            />
          }
        />
        {settings.requireBiometric && (
          <SettingRow
            icon="exit"
            label={t("settings.security.lockNow.label")}
            description={t("settings.security.lockNow.description")}
            isDark={isDark}
            onPress={lock}
            right={<Ionicons name="chevron-forward" size={20} color={isDark ? "#666666" : "#999999"} />}
          />
        )}
      </SettingSection>

      <SettingSection title={t("settings.sections.tailscale")} isDark={isDark}>
        <SettingRow
          icon="shield-checkmark"
          label={t("settings.tailscale.label")}
          description={tsSubtitle}
          isDark={isDark}
          onPress={() => router.push("/settings/tailscale")}
          right={
            <View style={styles.rowControls}>
              <Switch
                value={tailscale.phase === "connected" || tailscale.phase === "connecting"}
                onValueChange={handleTailscaleToggle}
                disabled={!tailscaleNative()}
                trackColor={{ false: "#767577", true: "#22c55e" }}
              />
              <Ionicons name="chevron-forward" size={20} color={isDark ? "#666666" : "#999999"} />
            </View>
          }
        />
      </SettingSection>

      <SettingSection title={t("settings.sections.notifications")} isDark={isDark}>
        {categories.map((category) => {
          const meta = categoryMeta[category]
          return (
            <SettingRow
              key={category}
              icon={meta.icon as keyof typeof Ionicons.glyphMap}
              label={t(meta.labelKey)}
              description={t(meta.descriptionKey)}
              isDark={isDark}
              right={
                <Switch
                  value={notifications[category]}
                  onValueChange={(value) => handleToggle(category, value)}
                  trackColor={{ false: "#767577", true: "#22c55e" }}
                />
              }
            />
          )
        })}
        {osGranted === false && (
          <View style={[styles.settingRow, isDark && styles.settingRowDark]}>
            <Text style={[styles.settingDescription, { color: "#ef4444", paddingLeft: 48 }]}>
              {t("settings.notifications.disabledNotice")}
            </Text>
          </View>
        )}
      </SettingSection>

      <SettingSection title={t("settings.sections.display")} isDark={isDark}>
        <SettingRow
          icon="time-outline"
          label={t("settings.display.messageTimestamps.label")}
          description={t("settings.display.messageTimestamps.description")}
          isDark={isDark}
          right={
            <Switch
              value={showMessageTimestamps}
              onValueChange={setShowMessageTimestamps}
              trackColor={{ false: "#767577", true: "#22c55e" }}
            />
          }
        />
      </SettingSection>

      <SettingSection title={t("settings.sections.privacy")} isDark={isDark}>
        <SettingRow
          icon="document-text"
          label={t("settings.privacy.privacyPolicy.label")}
          description={t("settings.privacy.privacyPolicy.description")}
          isDark={isDark}
          onPress={() => Linking.openURL(PRIVACY_POLICY_URL)}
          right={<Ionicons name="open-outline" size={20} color={isDark ? "#666666" : "#999999"} />}
        />
      </SettingSection>

      <SettingSection title={t("settings.sections.about")} isDark={isDark}>
        <SettingRow
          icon="language"
          label={t("settings.language.label")}
          description={localeLabels[locale]}
          isDark={isDark}
          onPress={handleLanguagePress}
          right={<Ionicons name="chevron-forward" size={20} color={isDark ? "#666666" : "#999999"} />}
        />
        <SettingRow
          icon="information-circle"
          label={t("settings.about.version")}
          // Was hard-coded "1.0.0" — wrong for every build ever shipped, and
          // the one place a user could have checked what they are running.
          description={CURRENT_VERSION}
          isDark={isDark}
        />
        <SettingRow
          icon="logo-github"
          label={t("settings.about.github.label")}
          description={t("settings.about.github.description")}
          isDark={isDark}
          onPress={() => Linking.openURL("https://github.com/anomalyco/opencode")}
          right={<Ionicons name="open-outline" size={20} color={isDark ? "#666666" : "#999999"} />}
        />
        <SettingRow
          icon="document-text"
          label={t("settings.about.docs.label")}
          description={t("settings.about.docs.description")}
          isDark={isDark}
          onPress={() => Linking.openURL("https://opencode.ai/docs")}
          right={<Ionicons name="open-outline" size={20} color={isDark ? "#666666" : "#999999"} />}
        />
      </SettingSection>

      <View style={styles.footer}>
        <Text style={[styles.footerText, isDark && styles.metaDark]}>{t("settings.footer.appName")}</Text>
        <Text style={[styles.footerText, isDark && styles.metaDark]}>{t("settings.footer.tagline")}</Text>
      </View>

      {/* Chat display picker sheet (issue #320, S12): tapping an option
          applies it immediately and dismisses the sheet. */}
      <Modal
        visible={chatDisplayPickerOpen}
        transparent
        animationType="slide"
        onRequestClose={() => setChatDisplayPickerOpen(false)}
      >
        <Pressable style={styles.pickerBackdrop} onPress={() => setChatDisplayPickerOpen(false)}>
          <Pressable style={[styles.pickerSheet, isDark && styles.pickerSheetDark]} onPress={() => undefined}>
            <Text style={[styles.pickerTitle, isDark && styles.textDark]}>{t("settings.chat.display.label")}</Text>
            {CHAT_DISPLAY_MODES.map((mode) => {
              const selected = mode === chatDisplayMode
              return (
                <TouchableOpacity
                  key={mode}
                  style={[styles.pickerOption, selected && styles.pickerOptionSelected, selected && isDark && styles.pickerOptionSelectedDark]}
                  onPress={() => {
                    void setChatDisplayMode(mode)
                    setChatDisplayPickerOpen(false)
                  }}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  testID={`chat-display-option-${mode}`}
                >
                  <View style={styles.pickerOptionText}>
                    <Text style={[styles.pickerOptionLabel, isDark && styles.textDark]}>
                      {chatDisplayLabels[mode].label}
                    </Text>
                    <Text style={[styles.pickerOptionDescription, isDark && styles.metaDark]}>
                      {chatDisplayLabels[mode].description}
                    </Text>
                  </View>
                  {selected && <Ionicons name="checkmark" size={20} color="#8b5cf6" />}
                </TouchableOpacity>
              )
            })}
            <Text style={[styles.pickerFooter, isDark && styles.metaDark]}>{t("settings.chat.display.footer")}</Text>
          </Pressable>
        </Pressable>
      </Modal>
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: "#f5f5f5",
  },
  containerDark: {
    backgroundColor: "#0a0a0a",
  },
  content: {
    paddingBottom: 32,
  },
  section: {
    marginTop: 24,
  },
  sectionTitle: {
    fontSize: 13,
    fontWeight: "600",
    color: "#666666",
    marginLeft: 16,
    marginBottom: 8,
    textTransform: "uppercase",
  },
  sectionTitleDark: {
    color: "#888888",
  },
  sectionContent: {
    backgroundColor: "#ffffff",
    borderTopWidth: 1,
    borderBottomWidth: 1,
    borderColor: "#e5e5e5",
  },
  sectionContentDark: {
    backgroundColor: "#1a1a1a",
    borderColor: "#2a2a2a",
  },
  settingRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: 12,
    paddingHorizontal: 16,
    borderBottomWidth: 1,
    borderBottomColor: "#e5e5e5",
  },
  settingRowDark: {
    borderBottomColor: "#2a2a2a",
  },
  settingIcon: {
    width: 36,
    height: 36,
    borderRadius: 8,
    backgroundColor: "#f5f5f5",
    justifyContent: "center",
    alignItems: "center",
    marginRight: 12,
  },
  settingIconDark: {
    backgroundColor: "#2a2a2a",
  },
  settingContent: {
    flex: 1,
  },
  rowControls: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  settingLabel: {
    fontSize: 16,
    color: "#0a0a0a",
  },
  textDark: {
    color: "#ffffff",
  },
  settingDescription: {
    fontSize: 13,
    color: "#666666",
    marginTop: 2,
  },
  metaDark: {
    color: "#888888",
  },
  valueWithChevron: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  valueText: {
    fontSize: 15,
    color: "#666666",
  },
  pickerBackdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.5)",
    justifyContent: "flex-end",
  },
  pickerSheet: {
    backgroundColor: "#ffffff",
    borderTopLeftRadius: 16,
    borderTopRightRadius: 16,
    padding: 16,
    paddingBottom: 32,
  },
  pickerSheetDark: {
    backgroundColor: "#1a1a1a",
  },
  pickerTitle: {
    fontSize: 17,
    fontWeight: "600",
    color: "#0a0a0a",
    marginBottom: 12,
  },
  pickerOption: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: 12,
    paddingHorizontal: 12,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: "transparent",
  },
  pickerOptionSelected: {
    borderColor: "#8b5cf6",
    backgroundColor: "#f5f3ff",
  },
  pickerOptionSelectedDark: {
    backgroundColor: "#1a1a2e",
  },
  pickerOptionText: {
    flex: 1,
  },
  pickerOptionLabel: {
    fontSize: 16,
    color: "#0a0a0a",
  },
  pickerOptionDescription: {
    fontSize: 13,
    color: "#666666",
    marginTop: 2,
  },
  pickerFooter: {
    fontSize: 13,
    color: "#666666",
    marginTop: 12,
    textAlign: "center",
  },
  footer: {
    alignItems: "center",
    padding: 32,
  },
  footerText: {
    fontSize: 13,
    color: "#999999",
    textAlign: "center",
  },
})
