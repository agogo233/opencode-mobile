import { useCallback } from "react"
import { View, Text, FlatList, TouchableOpacity, StyleSheet, Alert, Platform, ToastAndroid, ActivityIndicator } from "react-native"
import { useAppTheme } from "../../src/hooks/useAppTheme"
import * as Clipboard from "expo-clipboard"
import { router, useFocusEffect } from "expo-router"
import { Ionicons } from "@expo/vector-icons"
import { useTranslation } from "react-i18next"
import { useConnections } from "../../src/stores/connections"
import { useSettings } from "../../src/stores/settings"
import { useTailscale } from "../../src/stores/tailscale"
import type { ServerConnection } from "../../src/lib/types"

const PAGE_SIZE_OPTIONS = [10, 25, 50, 100, 200] as const

function ConnectionItem({
  connection,
  isDark,
  isActive,
  isSwitching,
  directMode,
  onSelect,
  onEdit,
  onDelete,
}: {
  connection: ServerConnection
  isDark: boolean
  isActive: boolean
  isSwitching: boolean
  directMode: boolean
  onSelect: () => void
  onEdit: () => void
  onDelete: () => void
}) {
  const { t } = useTranslation()
  const { isAmoled } = useAppTheme()
  const typeIcon =
    connection.type === "local"
      ? "wifi"
      : connection.type === "tunnel"
        ? "globe"
        : connection.type === "tailscale"
          ? "shield-checkmark"
          : "cloud"

  const handleCopy = async () => {
    try {
      await Clipboard.setStringAsync(connection.url)
      if (Platform.OS === "android") ToastAndroid.show(t("connectionsList.actionsAlert.copied"), ToastAndroid.SHORT)
    } catch {
      // clipboard optional
    }
  }
  const handleLongPress = () => {
    Alert.alert(connection.name, t("connectionsList.actionsAlert.message"), [
      { text: t("common.cancel"), style: "cancel" },
      { text: t("connectionsList.actionsAlert.copy"), onPress: () => void handleCopy() },
      { text: t("connectionsList.actionsAlert.edit"), onPress: onEdit },
      { text: t("common.delete"), style: "destructive", onPress: onDelete },
    ])
  }

  return (
    <TouchableOpacity
      style={[
        styles.connectionItem,
        isDark && styles.connectionItemDark,
        isAmoled && styles.connectionItemAmoled,
        isActive && styles.connectionItemActive,
        isActive && isDark && styles.connectionItemActiveDark,
        isActive && isAmoled && styles.connectionItemActiveAmoled,
      ]}
      onPress={onSelect}
      onLongPress={handleLongPress}
    >
      <View style={[styles.connectionIcon, isDark && styles.connectionIconDark, isAmoled && styles.connectionIconAmoled]}>
        <Ionicons name={typeIcon} size={24} color={isActive ? "#22c55e" : isDark ? "#888888" : "#666666"} />
      </View>
      <View style={styles.connectionContent}>
        <View style={styles.connectionHeader}>
          <Text
            style={[
              styles.connectionName,
              isDark && styles.textDark,
              isActive && styles.connectionNameActive,
              isActive && isDark && styles.connectionNameActiveDark,
            ]}
          >
            {connection.name}
          </Text>
          {isSwitching ? (
            <ActivityIndicator size="small" color={isDark ? "#8b5cf6" : "#6d28d9"} testID={`connection-switching-${connection.id}`} />
          ) : isActive ? (
            <View style={[styles.activeBadge, isDark && styles.activeBadgeDark]}>
              <Text style={[styles.activeBadgeText, isDark && styles.activeBadgeTextDark]}>
                {t("connectionsList.activeBadge")}
              </Text>
            </View>
          ) : null}
        </View>
        <View style={styles.connectionUrlRow}>
          <Text
            style={[styles.connectionUrl, isDark && styles.metaDark, isActive && styles.connectionUrlActive]}
            numberOfLines={1}
          >
            {connection.url}
          </Text>
          {connection.type === "tailscale" && (
            <View style={[styles.modeBadge, isDark && styles.modeBadgeDark]}>
              <Text style={[styles.modeBadgeText, isDark && styles.modeBadgeTextDark]}>
                {directMode ? t("connectionsList.directBadge") : t("connectionsList.relayBadge")}
              </Text>
            </View>
          )}
        </View>
        {connection.lastConnected && (
          <Text style={[styles.connectionMeta, isDark && styles.metaDark]}>
            {t("connectionsList.lastConnected", { date: new Date(connection.lastConnected).toLocaleDateString() })}
          </Text>
        )}
      </View>
      <TouchableOpacity onPress={onEdit} hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}>
        <Ionicons name="ellipsis-vertical" size={20} color={isDark ? "#666666" : "#999999"} />
      </TouchableOpacity>
    </TouchableOpacity>
  )
}

// Shown while the active connection rides the embedded Tailscale node but the
// node is not connected (process killed in background, auth expired, ...).
function TailscaleBanner({ isDark }: { isDark: boolean }) {
  const { t } = useTranslation()
  const { phase, busy, start } = useTailscale()
  const { activeConnection } = useConnections()
  if (activeConnection?.type !== "tailscale") return null
  if (phase === "connected" || phase === "connecting") return null
  return (
    <View style={[styles.tsBanner, isDark && styles.tsBannerDark]}>
      <Ionicons name="warning" size={16} color="#f59e0b" />
      <Text style={[styles.tsBannerText, isDark && styles.textDark]}>{t("connectionsList.tailscaleDown")}</Text>
      <TouchableOpacity onPress={() => start()} disabled={busy}>
        <Text style={styles.tsBannerAction}>{t("connectionsList.tailscaleReconnect")}</Text>
      </TouchableOpacity>
    </View>
  )
}

export default function ConnectionsScreen() {
  const { isDark, isAmoled } = useAppTheme()
  const { t } = useTranslation()

  // Selector-narrowed (#262 round 2 sibling sweep).
  const connections = useConnections((s) => s.connections)
  const activeConnection = useConnections((s) => s.activeConnection)
  const setActiveConnection = useConnections((s) => s.setActiveConnection)
  const removeConnection = useConnections((s) => s.removeConnection)
  const switchingId = useConnections((s) => s.switchingId)
  const directMode = useTailscale((s) => s.directMode)
  const { pageSize, setPageSize } = useSettings()

  // Refresh the embedded node status whenever the list is shown — the store's
  // phase can go stale while the user is elsewhere (no event bus on the Go side).
  useFocusEffect(
    useCallback(() => {
      void useTailscale.getState().refresh()
    }, []),
  )

  const handleDelete = (connection: ServerConnection) => {
    Alert.alert(
      t("connection.edit.alerts.deleteTitle"),
      t("connection.edit.alerts.deleteMessage", { name: connection.name }),
      [
        { text: t("common.cancel"), style: "cancel" },
        {
          text: t("common.delete"),
          style: "destructive",
          onPress: () => removeConnection(connection.id),
        },
      ],
    )
  }

  return (
    <View style={[styles.container, isDark && styles.containerDark, isAmoled && { backgroundColor: "#000000" }]}>
      {/* removeClippedSubviews off (#357, docs/transcript-list.md):
          every list explicit false — no clipping detach/reattach. */}
      <TailscaleBanner isDark={isDark} />
      <FlatList
        removeClippedSubviews={false}
        data={connections}
        keyExtractor={(item) => item.id}
        renderItem={({ item }) => (
          <ConnectionItem
            connection={item}
            isDark={isDark}
            isActive={activeConnection?.id === item.id}
            isSwitching={switchingId === item.id}
            directMode={directMode}
            onSelect={() => setActiveConnection(item.id)}
            onEdit={() => router.push(`/connection/${item.id}`)}
            onDelete={() => handleDelete(item)}
          />
        )}
        ListEmptyComponent={
          <View style={styles.emptyContainer}>
            <Ionicons name="server-outline" size={64} color={isDark ? "#444444" : "#cccccc"} />
            <Text style={[styles.emptyTitle, isDark && styles.textDark]}>{t("connectionsList.empty.title")}</Text>
            <Text style={[styles.emptySubtitle, isDark && styles.metaDark]}>
              {t("connectionsList.empty.subtitle")}
            </Text>
          </View>
        }
        ListHeaderComponent={
          <View style={[styles.header, isDark && styles.headerDark]}>
            <Text style={[styles.headerText, isDark && styles.metaDark]}>{t("connectionsList.header")}</Text>
          </View>
        }
        ListFooterComponent={
          <View style={[styles.settingsSection, isDark && styles.settingsSectionDark]}>
            <Text style={[styles.settingsTitle, isDark && styles.textDark]}>
              {t("connectionsList.preferences.title")}
            </Text>
            <View style={styles.settingRow}>
              <View style={styles.settingLabel}>
                <Ionicons name="layers-outline" size={18} color={isDark ? "#888888" : "#666666"} />
                <Text style={[styles.settingText, isDark && styles.textDark]}>
                  {t("connectionsList.preferences.pageSizeLabel")}
                </Text>
              </View>
              <View style={styles.pagePicker}>
                {PAGE_SIZE_OPTIONS.map((size) => (
                  <TouchableOpacity
                    key={size}
                    style={[
                      styles.pageOption,
                      isDark && styles.pageOptionDark,
                      isAmoled && styles.pageOptionAmoled,
                      pageSize === size && styles.pageOptionActive,
                      pageSize === size && isDark && styles.pageOptionActiveDark,
                    ]}
                    onPress={() => setPageSize(size)}
                  >
                    <Text
                      style={[
                        styles.pageOptionText,
                        isDark && styles.metaDark,
                        pageSize === size && styles.pageOptionTextActive,
                      ]}
                    >
                      {size}
                    </Text>
                  </TouchableOpacity>
                ))}
              </View>
            </View>
            <Text style={[styles.settingHint, isDark && styles.metaDark]}>
              {t("connectionsList.preferences.pageSizeHint")}
            </Text>
          </View>
        }
        contentContainerStyle={connections.length === 0 ? styles.emptyContent : undefined}
      />

      {/* FAB to add connection */}
      <TouchableOpacity style={[styles.fab, isDark && styles.fabDark]} onPress={() => router.push("/connection/add")}>
        <Ionicons name="add" size={28} color={isDark ? "#0a0a0a" : "#ffffff"} />
      </TouchableOpacity>
    </View>
  )
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: "#ffffff",
  },
  containerDark: {
    backgroundColor: "#111111",
  },
  tsBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingVertical: 8,
    paddingHorizontal: 16,
    backgroundColor: "#fffbeb",
    borderBottomWidth: 1,
    borderBottomColor: "#fde68a",
  },
  tsBannerDark: {
    backgroundColor: "#2a2110",
    borderBottomColor: "#4a3b15",
  },
  tsBannerText: {
    fontSize: 13,
    color: "#92400e",
    flex: 1,
  },
  tsBannerAction: {
    fontSize: 13,
    fontWeight: "700",
    color: "#b45309",
  },
  header: {
    padding: 16,
    borderBottomWidth: 1,
    borderBottomColor: "#e5e5e5",
  },
  headerDark: {
    borderBottomColor: "#1a1a1a",
  },
  headerText: {
    fontSize: 13,
    color: "#666666",
  },
  connectionItem: {
    flexDirection: "row",
    alignItems: "center",
    padding: 16,
    borderBottomWidth: 1,
    borderBottomColor: "#e5e5e5",
  },
  connectionItemDark: {
    borderBottomColor: "#1a1a1a",
  },
  connectionItemAmoled: {
    backgroundColor: "#000000",
    borderBottomColor: "#1a1a1a",
  },
  connectionItemActive: {
    backgroundColor: "#f0fdf4",
  },
  connectionItemActiveDark: {
    backgroundColor: "#1a2e1a",
  },
  connectionItemActiveAmoled: {
    backgroundColor: "#071407",
  },
  connectionIcon: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: "#f5f5f5",
    justifyContent: "center",
    alignItems: "center",
    marginRight: 12,
  },
  connectionIconDark: { backgroundColor: "#1a1a1a" },
  connectionIconAmoled: { backgroundColor: "#000000" },
  connectionContent: {
    flex: 1,
  },
  connectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  connectionName: {
    fontSize: 16,
    fontWeight: "600",
    color: "#0a0a0a",
  },
  connectionNameActive: {
    color: "#0a0a0a",
  },
  connectionNameActiveDark: {
    color: "#ffffff",
  },
  textDark: {
    color: "#ffffff",
  },
  activeBadge: {
    backgroundColor: "#22c55e",
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 4,
  },
  activeBadgeDark: {
    backgroundColor: "#16a34a",
  },
  activeBadgeText: {
    color: "#ffffff",
    fontSize: 11,
    fontWeight: "600",
  },
  activeBadgeTextDark: {
    color: "#ffffff",
  },
  connectionUrl: {
    fontSize: 13,
    color: "#666666",
    flexShrink: 1,
  },
  connectionUrlActive: {
    color: "#888888",
  },
  connectionUrlRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginTop: 2,
  },
  modeBadge: {
    backgroundColor: "#e0f2fe",
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 4,
  },
  modeBadgeDark: {
    backgroundColor: "#0c2d48",
  },
  modeBadgeText: {
    color: "#0369a1",
    fontSize: 10,
    fontWeight: "600",
  },
  modeBadgeTextDark: {
    color: "#7dd3fc",
  },
  connectionMeta: {
    fontSize: 12,
    color: "#999999",
    marginTop: 4,
  },
  metaDark: {
    color: "#888888",
  },
  emptyContainer: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    padding: 32,
  },
  emptyTitle: {
    fontSize: 20,
    fontWeight: "600",
    marginTop: 16,
    color: "#0a0a0a",
  },
  emptySubtitle: {
    fontSize: 14,
    color: "#666666",
    marginTop: 8,
    textAlign: "center",
  },
  emptyContent: {
    flex: 1,
  },
  fab: {
    position: "absolute",
    right: 16,
    bottom: 16,
    width: 56,
    height: 56,
    borderRadius: 28,
    backgroundColor: "#0a0a0a",
    justifyContent: "center",
    alignItems: "center",
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.25,
    shadowRadius: 4,
    elevation: 5,
  },
  fabDark: {
    backgroundColor: "#ffffff",
  },
  settingsSection: {
    padding: 16,
    borderTopWidth: 1,
    borderTopColor: "#e5e5e5",
    marginTop: 16,
    gap: 10,
  },
  settingsSectionDark: {
    borderTopColor: "#1a1a1a",
  },
  settingsTitle: {
    fontSize: 15,
    fontWeight: "700",
    color: "#0a0a0a",
  },
  settingRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  settingLabel: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  settingText: {
    fontSize: 14,
    color: "#0a0a0a",
  },
  pagePicker: {
    flexDirection: "row",
    gap: 6,
  },
  pageOption: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: "#e5e5e5",
    backgroundColor: "#f5f5f5",
  },
  pageOptionDark: {
    borderColor: "#2a2a2a",
    backgroundColor: "#1a1a1a",
  },
  pageOptionAmoled: { borderColor: "#1a1a1a", backgroundColor: "#000000" },
  pageOptionActive: {
    backgroundColor: "#0a0a0a",
    borderColor: "#0a0a0a",
  },
  pageOptionActiveDark: {
    backgroundColor: "#3b82f6",
    borderColor: "#3b82f6",
  },
  pageOptionText: {
    fontSize: 13,
    fontWeight: "500",
    color: "#666666",
  },
  pageOptionTextActive: {
    color: "#ffffff",
  },
  settingHint: {
    fontSize: 12,
    color: "#999999",
  },
})
