import { useEffect, useRef, useState } from "react"
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  ScrollView,
  StyleSheet,
  Switch,
  useColorScheme,
  Platform,
  Alert,
  Linking,
} from "react-native"
import { KeyboardAvoidingView } from "react-native-keyboard-controller"
import { Ionicons } from "@expo/vector-icons"
import { useTranslation } from "react-i18next"
import * as Clipboard from "expo-clipboard"
import { useTailscale } from "../../src/stores/tailscale"
import { tailscaleNative } from "../../src/lib/tailscale"
import { isInsecureControlUrl, isValidControlUrl } from "../../src/lib/control-url"
import { controlUrlGate } from "../../src/lib/tailscale-policy"

const PHASE_COLORS: Record<string, string> = {
  connected: "#22c55e",
  connecting: "#3b82f6",
  error: "#ef4444",
}

export default function TailscaleSettingsScreen() {
  const colorScheme = useColorScheme()
  const isDark = colorScheme === "dark"
  const { t } = useTranslation()

  const { phase, ipv4, ipv6, error, loginUrl, controlUrl, authKey, deviceName, busy, allowInsecureControl, ephemeral, directMode, loadConfig, saveConfig, setAllowInsecureControl, start, stop, refresh, resetIdentity } =
    useTailscale()

  const [controlUrlInput, setControlUrlInput] = useState("")
  const [authKeyInput, setAuthKeyInput] = useState("")
  const [hostnameInput, setHostnameInput] = useState("")
  const [ephemeralInput, setEphemeralInput] = useState(false)
  const [directModeInput, setDirectModeInput] = useState(false)
  const [showKey, setShowKey] = useState(false)
  const [hydrated, setHydrated] = useState(false)
  const [copied, setCopied] = useState(false)
  const [loginCopied, setLoginCopied] = useState(false)
  // Re-entrancy guard for handleToggle's async gaps (confirm dialog,
  // saveConfig) where the store `busy` flag is not set yet.
  const toggling = useRef(false)
  // Escape hatch UI: hidden until the user long-presses the Identity heading.
  const [showInsecureToggle, setShowInsecureToggle] = useState(false)

  useEffect(() => {
    loadConfig()
  }, [])

  // Hydrate the fields from the persisted config exactly once, so typing
  // doesn't fight the store.
  useEffect(() => {
    if (hydrated || !useTailscale.getState().configLoaded) return
    setControlUrlInput(controlUrl)
    setAuthKeyInput(authKey)
    setHostnameInput(deviceName)
    setEphemeralInput(ephemeral)
    setDirectModeInput(directMode)
    setHydrated(true)
  }, [controlUrl, authKey, deviceName, ephemeral, directMode, hydrated])

  // Cheap status poll while the page is open (the Go side has no event bus).
  useEffect(() => {
    const id = setInterval(() => {
      refresh()
    }, 3000)
    return () => clearInterval(id)
  }, [])

  // The control URL is optional: an empty value targets the official
  // Tailscale coordination server. The auth key is optional too: leave it
  // empty to approve the node interactively in the control server's web UI.
  // Both may be empty — that starts an official-Tailscale interactive login.
  const configured = true
  const connected = phase === "connected"
  const dotColor = PHASE_COLORS[phase] ?? (isDark ? "#666666" : "#999999")

  const confirmInsecureControl = () =>
    new Promise<boolean>((resolve) => {
      Alert.alert(
        t("settings.tailscale.page.insecureControlTitle"),
        t("settings.tailscale.page.insecureControlMessage"),
        [
          { text: t("common.cancel"), style: "cancel", onPress: () => resolve(false) },
          { text: t("common.ok"), onPress: () => resolve(true) },
        ],
      )
    })

  // Shared insecure-control gate for every save+start path below: blocks
  // plaintext control servers outright, confirms first when consent was
  // never granted. Also validates the URL shape so a bare hostname fails with
  // a localized message instead of a raw native error. Resolves false when
  // the caller must abort.
  const gateControlUrl = async () => {
    if (controlUrlInput.trim() !== "" && !isValidControlUrl(controlUrlInput)) {
      Alert.alert(
        t("settings.tailscale.page.invalidControlTitle"),
        t("settings.tailscale.page.invalidControlMessage"),
      )
      return false
    }
    const decision = controlUrlGate(isInsecureControlUrl(controlUrlInput), allowInsecureControl)
    if (decision === "block") {
      Alert.alert(
        t("settings.tailscale.page.insecureControlBlockedTitle"),
        t("settings.tailscale.page.insecureControlBlockedMessage"),
      )
      return false
    }
    if (decision === "confirm") return confirmInsecureControl()
    return true
  }

  const confirmReset = () =>
    new Promise<boolean>((resolve) => {
      Alert.alert(
        t("settings.tailscale.page.resetTitle"),
        t("settings.tailscale.page.resetMessage"),
        [
          { text: t("common.cancel"), style: "cancel", onPress: () => resolve(false) },
          { text: t("common.ok"), onPress: () => resolve(true) },
        ],
      )
    })

  const handleReset = async () => {
    if (!(await confirmReset())) return
    await resetIdentity()
    // Drop the locally mirrored auth key so the form reflects the reset; the
    // node re-enrolls fresh on the next start.
    setAuthKeyInput("")
    setShowKey(false)
  }

  const handleToggle = async () => {
    if (toggling.current) return
    toggling.current = true
    try {
      await runToggle()
    } finally {
      toggling.current = false
    }
  }

  const runToggle = async () => {
    if (connected || phase === "connecting") {
      // A pending mode flip only takes effect across a node restart (the
      // routing switch and listener reconfigure at start). Ask instead of
      // silently stopping and discarding the flip. During an enrollment
      // ("connecting") a restart would reset the approval window, so that
      // phase just stops below.
      if (connected && directModeInput !== directMode) {
        if (!configured) {
          Alert.alert(t("settings.tailscale.page.notConfiguredTitle"), t("settings.tailscale.page.notConfigured"))
          return
        }
        if (!(await gateControlUrl())) return
        const restart = await new Promise<boolean>((resolve) => {
          Alert.alert(t("settings.tailscale.page.modeRestartTitle"), t("settings.tailscale.page.modeRestartMessage"), [
            { text: t("common.cancel"), style: "cancel", onPress: () => resolve(false) },
            { text: t("common.ok"), onPress: () => resolve(true) },
          ])
        })
        if (!restart) return
        await saveConfig({
          controlUrl: controlUrlInput,
          authKey: authKeyInput,
          hostname: hostnameInput,
          // Ephemeral requires a reusable auth key; a keyless enrollment has
          // to re-approve on every start, so force it off without one.
          ephemeral: ephemeralInput && authKeyInput.trim() !== "",
          directMode: directModeInput,
        })
        await stop()
        if (!(await start())) await refresh()
        return
      }
      // Connecting covers a pending keyless enrollment: cancel it instead of
      // stacking another start, which would reset the approval window.
      await stop()
      return
    }
    if (!configured) {
      Alert.alert(t("settings.tailscale.page.notConfiguredTitle"), t("settings.tailscale.page.notConfigured"))
      return
    }
    if (!(await gateControlUrl())) return
    await saveConfig({
      controlUrl: controlUrlInput,
      authKey: authKeyInput,
      hostname: hostnameInput,
      ephemeral: ephemeralInput && authKeyInput.trim() !== "",
      directMode: directModeInput,
    })
    await start()
  }

  const copyAddress = async () => {
    const value = ipv4 || ipv6
    if (!value) return
    try {
      await Clipboard.setStringAsync(value)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      // clipboard optional
    }
  }

  const copyLoginUrl = async () => {
    if (!loginUrl) return
    try {
      await Clipboard.setStringAsync(loginUrl)
      setLoginCopied(true)
      setTimeout(() => setLoginCopied(false), 1500)
    } catch {
      // clipboard optional
    }
  }

  const buttonLabel = busy
    ? connected || phase === "connecting"
      ? t("settings.tailscale.page.stopping")
      : t("settings.tailscale.page.starting")
    : connected
      ? t("settings.tailscale.page.stop")
      : phase === "connecting"
        ? t("settings.tailscale.page.cancel")
        : phase === "error"
          ? t("settings.tailscale.page.retry")
          : t("settings.tailscale.page.start")

  return (
    <KeyboardAvoidingView
      style={[styles.container, isDark && styles.containerDark]}
      behavior="padding"
      automaticOffset={Platform.OS === "android"}
      keyboardVerticalOffset={Platform.OS === "ios" ? 90 : 0}
    >
      <ScrollView style={{ flex: 1 }} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        {/* Status */}
        <Text style={[styles.sectionTitle, isDark && styles.textDark]}>{t("settings.tailscale.page.statusTitle")}</Text>
        <View style={[styles.card, isDark && styles.cardDark]}>
          <View style={styles.statusRow}>
            <View style={[styles.dot, { backgroundColor: dotColor }]} />
            <Text style={[styles.statusText, isDark && styles.textDark]}>
              {tailscaleNative()
                ? t(`settings.tailscale.page.phase.${phase}`)
                : t("settings.tailscale.page.unavailable")}
            </Text>
          </View>
          {(ipv4 || ipv6) && (
            <View style={styles.addressRow}>
              <Text style={[styles.addressLabel, isDark && styles.metaDark]}>
                {t("settings.tailscale.page.localAddress")}
              </Text>
              <Text style={[styles.addressValue, isDark && styles.textDark]}>{ipv4 || ipv6}</Text>
              <TouchableOpacity onPress={copyAddress} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
                <Text style={styles.copyText}>
                  {copied ? t("settings.tailscale.page.copied") : t("settings.tailscale.page.copy")}
                </Text>
              </TouchableOpacity>
            </View>
          )}
          {hostnameInput.trim() !== "" && (
            <View style={styles.addressRow}>
              <Text style={[styles.addressLabel, isDark && styles.metaDark]}>
                {t("settings.tailscale.page.deviceName")}
              </Text>
              <Text style={[styles.addressValue, isDark && styles.textDark]}>{hostnameInput}</Text>
            </View>
          )}
          {error !== "" && <Text style={styles.errorText}>{error}</Text>}
        </View>

        {/* Pending keyless enrollment: surface the approval link */}
        {phase === "connecting" && loginUrl !== "" && (
          <View style={[styles.card, styles.loginCard, isDark && styles.cardDark]}>
            <Text style={[styles.label, isDark && styles.labelDark]}>
              {t("settings.tailscale.page.loginPendingTitle")}
            </Text>
            <Text style={[styles.hint, isDark && styles.hintDark]}>
              {t("settings.tailscale.page.loginPendingHint")}
            </Text>
            <Text style={[styles.loginUrl, isDark && styles.textDark]} numberOfLines={1} ellipsizeMode="middle">
              {loginUrl}
            </Text>
            <View style={styles.loginActions}>
              <TouchableOpacity
                style={styles.loginButton}
                onPress={() => {
                  Linking.openURL(loginUrl).catch(() => {})
                }}
              >
                <Text style={styles.loginButtonText}>{t("settings.tailscale.page.loginOpen")}</Text>
              </TouchableOpacity>
              <TouchableOpacity style={[styles.loginButton, styles.loginButtonSecondary]} onPress={copyLoginUrl}>
                <Text style={[styles.loginButtonText, styles.loginButtonTextSecondary, isDark && styles.textDark]}>
                  {loginCopied ? t("settings.tailscale.page.copied") : t("settings.tailscale.page.loginCopy")}
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        )}

        {/* Identity */}
        <Text
          style={[styles.sectionTitle, isDark && styles.textDark]}
          onLongPress={() => setShowInsecureToggle(!showInsecureToggle)}
        >
          {t("settings.tailscale.page.identityTitle")}
        </Text>
        <View style={[styles.card, isDark && styles.cardDark]}>
          <Text style={[styles.label, isDark && styles.labelDark]}>
            {t("settings.tailscale.page.controlUrl")}
          </Text>
          <TextInput
            style={[styles.input, isDark && styles.inputDark]}
            placeholder="https://headscale.example.com"
            placeholderTextColor={isDark ? "#666666" : "#999999"}
            value={controlUrlInput}
            onChangeText={setControlUrlInput}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
          />
          <Text style={[styles.hint, isDark && styles.hintDark]}>{t("settings.tailscale.page.controlUrlHint")}</Text>

          <Text style={[styles.label, isDark && styles.labelDark]}>{t("settings.tailscale.page.authKey")}</Text>
          <View style={styles.keyRow}>
            <TextInput
              style={[styles.input, styles.keyInput, isDark && styles.inputDark]}
              placeholder="tskey-auth-..."
              placeholderTextColor={isDark ? "#666666" : "#999999"}
              value={authKeyInput}
              onChangeText={setAuthKeyInput}
              autoCapitalize="none"
              autoCorrect={false}
              secureTextEntry={!showKey}
            />
            <TouchableOpacity onPress={() => setShowKey(!showKey)} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
              <Ionicons name={showKey ? "eye-off" : "eye"} size={20} color={isDark ? "#888888" : "#666666"} />
            </TouchableOpacity>
          </View>
          <Text style={[styles.hint, isDark && styles.hintDark]}>{t("settings.tailscale.page.authKeyHint")}</Text>

          <Text style={[styles.label, isDark && styles.labelDark]}>{t("settings.tailscale.page.hostnameLabel")}</Text>
          <TextInput
            style={[styles.input, isDark && styles.inputDark]}
            placeholder="opencode-phone"
            placeholderTextColor={isDark ? "#666666" : "#999999"}
            value={hostnameInput}
            onChangeText={setHostnameInput}
            autoCapitalize="none"
            autoCorrect={false}
          />
          <Text style={[styles.hint, isDark && styles.hintDark]}>{t("settings.tailscale.page.hostnameHint")}</Text>

          <View style={styles.insecureRow}>
            <Text style={[styles.label, isDark && styles.labelDark]}>
              {t("settings.tailscale.page.ephemeralLabel")}
            </Text>
            <Switch value={ephemeralInput} onValueChange={setEphemeralInput} disabled={authKeyInput.trim() === ""} />
          </View>
          <Text style={[styles.hint, isDark && styles.hintDark]}>
            {authKeyInput.trim() === ""
              ? t("settings.tailscale.page.ephemeralNeedsKeyHint")
              : t("settings.tailscale.page.ephemeralHint")}
          </Text>

          {showInsecureToggle && (
            <View style={styles.insecureRow}>
              <Text style={[styles.hint, isDark && styles.hintDark]}>
                {t("settings.tailscale.page.allowInsecureControl")}
              </Text>
              <Switch
                value={allowInsecureControl}
                onValueChange={(value) => {
                  // Persist may fail (device-locked keystore); the store only
                  // updates on success, so the switch visually snaps back.
                  void setAllowInsecureControl(value).catch(() => {})
                }}
              />
            </View>
          )}
        </View>

        {/* Connection mode */}
        <Text style={[styles.sectionTitle, isDark && styles.textDark]}>
          {t("settings.tailscale.page.connectionModeTitle")}
        </Text>
        <View style={[styles.card, isDark && styles.cardDark]}>
          <View style={styles.modeSeg}>
            <TouchableOpacity
              style={[styles.modeOpt, !directModeInput && styles.modeOptOn]}
              onPress={() => setDirectModeInput(false)}
            >
              <Text style={[styles.modeOptText, !directModeInput && styles.modeOptTextOn]}>
                {t("settings.tailscale.page.modeRelay")}
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.modeOpt, directModeInput && styles.modeOptOn]}
              onPress={() => setDirectModeInput(true)}
            >
              <Text style={[styles.modeOptText, directModeInput && styles.modeOptTextOn]}>
                {t("settings.tailscale.page.modeDirect")}
              </Text>
            </TouchableOpacity>
          </View>
          <Text style={[styles.hint, isDark && styles.hintDark]}>
            {directModeInput ? t("settings.tailscale.page.modeDirectDesc") : t("settings.tailscale.page.modeRelayDesc")}
          </Text>
          <Text style={[styles.hint, isDark && styles.hintDark]}>{t("settings.tailscale.page.modeHint")}</Text>
        </View>

        {/* Primary action */}
        <TouchableOpacity
          style={[
            styles.actionButton,
            isDark && styles.actionButtonDark,
            (connected || phase === "connecting") && styles.actionButtonStop,
          ]}
          onPress={handleToggle}
          disabled={busy}
        >
          <Text
            style={[
              styles.actionButtonText,
              isDark && styles.actionButtonTextDark,
              (connected || phase === "connecting") && styles.actionButtonTextStop,
            ]}
          >
            {buttonLabel}
          </Text>
        </TouchableOpacity>

        <TouchableOpacity style={styles.resetButton} onPress={handleReset} disabled={busy}>
          <Text style={[styles.resetButtonText, isDark && styles.resetButtonTextDark]}>
            {t("settings.tailscale.page.forgetDevice")}
          </Text>
        </TouchableOpacity>

        <Text style={[styles.help, isDark && styles.hintDark]}>{t("settings.tailscale.page.help")}</Text>
      </ScrollView>
    </KeyboardAvoidingView>
  )
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: "#ffffff",
  },
  containerDark: {
    backgroundColor: "#0a0a0a",
  },
  content: {
    padding: 16,
    paddingBottom: 32,
  },
  sectionTitle: {
    fontSize: 13,
    fontWeight: "600",
    color: "#666666",
    textTransform: "uppercase",
    marginTop: 16,
    marginBottom: 8,
  },
  card: {
    backgroundColor: "#f5f5f5",
    borderRadius: 12,
    padding: 16,
    gap: 10,
  },
  cardDark: {
    backgroundColor: "#1a1a1a",
  },
  statusRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  dot: {
    width: 10,
    height: 10,
    borderRadius: 5,
  },
  statusText: {
    fontSize: 16,
    fontWeight: "600",
    color: "#0a0a0a",
  },
  addressRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  addressLabel: {
    fontSize: 13,
    color: "#666666",
    width: 90,
  },
  addressValue: {
    fontSize: 14,
    color: "#0a0a0a",
    flex: 1,
  },
  copyText: {
    fontSize: 13,
    color: "#6366f1",
    fontWeight: "600",
  },
  errorText: {
    fontSize: 13,
    color: "#ef4444",
  },
  loginCard: {
    borderWidth: 1,
    borderColor: "#3b82f6",
  },
  loginUrl: {
    fontSize: 12,
    color: "#0a0a0a",
    fontFamily: "monospace",
  },
  loginActions: {
    flexDirection: "row",
    gap: 8,
  },
  loginButton: {
    flex: 1,
    alignItems: "center",
    paddingVertical: 10,
    paddingHorizontal: 8,
    borderRadius: 8,
    backgroundColor: "#3b82f6",
  },
  loginButtonSecondary: {
    backgroundColor: "#e0e7ff",
  },
  loginButtonText: {
    fontSize: 13,
    fontWeight: "600",
    color: "#ffffff",
  },
  loginButtonTextSecondary: {
    color: "#1e40af",
  },
  label: {
    fontSize: 14,
    fontWeight: "600",
    color: "#0a0a0a",
    marginTop: 4,
    marginBottom: 6,
  },
  labelDark: {
    color: "#ffffff",
  },
  input: {
    backgroundColor: "#ffffff",
    borderRadius: 8,
    paddingHorizontal: 16,
    paddingVertical: 12,
    fontSize: 16,
    color: "#0a0a0a",
  },
  inputDark: {
    backgroundColor: "#0a0a0a",
    color: "#ffffff",
  },
  keyRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  keyInput: {
    flex: 1,
  },
  insecureRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  modeSeg: {
    flexDirection: "row",
    backgroundColor: "#e5e7eb",
    borderRadius: 10,
    padding: 3,
    gap: 3,
  },
  modeOpt: {
    flex: 1,
    alignItems: "center",
    paddingVertical: 9,
    borderRadius: 8,
  },
  modeOptOn: {
    backgroundColor: "#3b82f6",
  },
  modeOptText: {
    fontSize: 13,
    fontWeight: "600",
    color: "#666666",
  },
  modeOptTextOn: {
    color: "#ffffff",
  },
  hint: {
    fontSize: 12,
    color: "#888888",
    marginTop: 4,
  },
  textDark: {
    color: "#ffffff",
  },
  metaDark: {
    color: "#888888",
  },
  hintDark: {
    color: "#888888",
  },
  actionButton: {
    alignItems: "center",
    justifyContent: "center",
    padding: 16,
    borderRadius: 12,
    backgroundColor: "#0a0a0a",
    marginTop: 24,
  },
  actionButtonDark: {
    backgroundColor: "#ffffff",
  },
  actionButtonStop: {
    backgroundColor: "#fef2f2",
    borderWidth: 1,
    borderColor: "#ef4444",
  },
  actionButtonText: {
    fontSize: 16,
    fontWeight: "600",
    color: "#ffffff",
  },
  actionButtonTextDark: {
    color: "#0a0a0a",
  },
  actionButtonTextStop: {
    color: "#ef4444",
  },
  resetButton: {
    alignItems: "center",
    justifyContent: "center",
    padding: 12,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: "#d1d5db",
    marginTop: 12,
  },
  resetButtonText: {
    fontSize: 14,
    fontWeight: "600",
    color: "#ef4444",
  },
  resetButtonTextDark: {
    color: "#f87171",
  },
  help: {
    fontSize: 13,
    color: "#666666",
    lineHeight: 20,
    marginTop: 16,
  },
})
