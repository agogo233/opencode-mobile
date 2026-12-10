import { memo, useState } from "react"
import { View, Text, Image, StyleSheet, ScrollView, TouchableOpacity, Dimensions, Platform, ActivityIndicator } from "react-native"
import { Ionicons } from "@expo/vector-icons"
import { useTranslation } from "react-i18next"
import { Markdown, LinkifiedText } from "../markdown"
import { ToolCallCard } from "./ToolCallCard"
import { ReasoningBlock } from "./ReasoningBlock"
import { ActivityGroup } from "./ActivityGroup"
import { FileAttachmentChip } from "./FileAttachmentChip"
import { isDeviceLoadableImage } from "../../lib/file-mime"
import { nameOf } from "../../lib/path-utils"
import type { Message, Part } from "../../lib/sdk"
import { hasSelectableContent } from "../../lib/message-text"
import { activityPresentation, summarizeActivity, type ChatDisplayMode } from "../../lib/chat-activity-group"
import { formatMessageTimestamp } from "../../lib/message-timestamp"
import { boundForDisplay, chunkText, MAX_INITIAL_CHUNKS, MAX_INITIAL_TOOL_CARDS } from "../../lib/text-bounds"
import type { CompactionState } from "../../lib/compaction-state"
import { useSessions } from "../../stores/sessions"

const SCREEN_WIDTH = Dimensions.get("window").width

// Same relative format as formatTime in SessionInfo.tsx (duplicated because
// that helper is module-private and this component must not depend on that
// file — same convention as SubagentSection.tsx). Keys come from the shared
// chat.sessionInfo.time catalog, so all locales already carry them.
type Translate = ReturnType<typeof useTranslation>["t"]

function formatTime(ts: number, t: Translate): string {
  const diff = Date.now() - ts
  const mins = Math.floor(diff / 60_000)
  if (mins < 1) return t("chat.sessionInfo.time.justNow")
  if (mins < 60) return t("chat.sessionInfo.time.minutesAgo", { count: mins })
  const hours = Math.floor(mins / 60)
  if (hours < 24) return t("chat.sessionInfo.time.hoursAgo", { count: hours })
  const days = Math.floor(hours / 24)
  if (days < 7) return t("chat.sessionInfo.time.daysAgo", { count: days })
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" })
}

interface Props {
  message: Message
  /** Optional: when omitted, the bubble subscribes to its own parts row-level
      (SessionItem-style), so a streamed update to one message only re-renders
      that bubble instead of the whole list. The prop is kept for embedders
      that already hold the parts (e.g. the demo screen). */
  parts?: Part[]
  isDark: boolean
  showTimestamp?: boolean
  timestampLocale?: string
  // Message actions arrive as buttons in the bubble header (see the header
  // comment in the render). There is deliberately no bubble-wide press or
  // long-press: it competed with horizontal scrolling in code blocks and with
  // text selection, and holding a message no longer pops anything. Handlers are
  // identified by messageID (not a closure over parts) so they stay correct even
  // if the memo below bails on a stale render.
  onSelectText?: (messageID: string) => void
  onEdit?: (messageID: string) => void
  // The compaction round this message started (set only on the user message
  // that carries the compaction part): running = its summary is still being
  // generated, done = finished, failed = the round never completed. Rendered
  // as the bubble's own indicator, so a compaction is visible in the
  // transcript instead of an empty user bubble.
  compaction?: CompactionState
  // Chat display mode (issue #320). "full" is the pre-#320 rendering,
  // untouched; "compact" folds >= 3 activity parts into one group row;
  // "messages" folds >= 1 into a chip. Defaults to "full" so callers that
  // do not pass a mode (the demo screen) render exactly as before.
  displayMode?: ChatDisplayMode
  // Activity-group expansion, owned by the session screen in a set keyed by
  // message id so it survives FlatList cell recycling (issue #320).
  activityExpanded?: boolean
  onToggleActivity?: (messageID: string) => void
}

// TODO: Replace with streamdown-rn once React 19 types PR lands - it has
// built-in block-level memoization that eliminates re-renders for stable blocks

// Stable empty array so a message with no parts yet keeps a constant reference
// (a fresh [] per render would defeat React.memo's bail-out on unrendered rows).
const EMPTY_PARTS: Part[] = []

// Row-level parts subscription. This is what makes a streamed update re-render
// ONLY this bubble: the store keeps unchanged messages' parts array references
// stable (sessions.ts handleEvent maps only the touched message), so the
// selector below returns the same reference for every other message and they
// never wake up. props.parts wins when provided (demo screen, etc.).
//
// The hook is ALWAYS called (never gated on `provided`) to stay hook-rule
// compliant: a conditional subscription would change the hook count when an
// embedder toggles `parts` across renders. When `provided` is set the store
// subscription still runs but selects an id that has no parts (demo script
// ids) so it stays EMPTY_PARTS — zero re-renders, zero overhead.
function useBubbleParts(messageID: string, provided?: Part[]): Part[] {
  const subscribed = useSessions((s) => s.parts[messageID])
  return provided ?? subscribed ?? EMPTY_PARTS
}

export const MessageBubble = memo(
function MessageBubble({
    message,
    parts: providedParts,
    isDark,
    showTimestamp = false,
    timestampLocale,
    onSelectText,
    onEdit,
    compaction,
    displayMode = "full",
    activityExpanded = false,
    onToggleActivity,
  }: Props) {
    const { t } = useTranslation()
    const isUser = message.role === "user"
    // Row-level parts subscription (perf): the row only wakes when its own
    // parts change, not on every streamed token in the session.
    const parts = useBubbleParts(message.id, providedParts)
    const timestamp = showTimestamp ? formatMessageTimestamp(message.time.created, timestampLocale) : undefined
    const [toolWindows, setToolWindows] = useState(1)
    const [errorWindows, setErrorWindows] = useState(1)
    // Still streaming (no completion time): render in full — new content
    // arrives incrementally and the user is watching the tail. Completed
    // messages window their mount batch (issue #345).
    const live = !message.time.completed

    const textParts = parts.filter((p) => p.type === "text")
    const reasoningParts = parts.filter((p) => p.type === "reasoning")
    const toolParts = parts.filter((p) => p.type === "tool")
    // file:// references can't be decoded on-device — render them as chips.
    const imageParts = parts.filter((p) => p.type === "file" && isDeviceLoadableImage(p))
    const fileParts = parts.filter((p) => p.type === "file" && !isDeviceLoadableImage(p))
    const text = textParts.map((p) => p.text).join("\n") || ""
    const reasoning = reasoningParts.map((p) => p.text).join("\n") || ""
    // Bounded mount batch (issue #345): tool-part count per message is
    // unbounded (a long agent run carries hundreds), and every card mounted
    // in one commit. Completed messages mount MAX_INITIAL_TOOL_CARDS
    // initially; each "Show more" tap mounts another window.
    const visibleTools = live ? toolParts : toolParts.slice(0, MAX_INITIAL_TOOL_CARDS * toolWindows)
    // Chat display mode (issue #320): how this message's activity renders.
    // "direct" is the pre-#320 layout below (reasoning block above the text,
    // one card per tool) — Full mode always takes it, Compact takes it for
    // 1-2 activity parts. "group"/"chip" fold reasoning + tools into an
    // ActivityGroup below the text. User messages never group.
    const presentation = isUser ? "direct" : activityPresentation(displayMode, summarizeActivity(parts).count)
    const grouped = presentation === "group" || presentation === "chip"

    return (
      <View
        style={[
          s.bubble,
          isUser ? s.user : s.assistant,
          isUser && isDark && s.userDark,
          !isUser && isDark && s.assistantDark,
        ]}
        testID={`chat-bubble-${message.role}`}
      >
        {/* Role indicator */}
        <View style={s.header}>
          <Ionicons
            name={isUser ? "person" : "sparkles"}
            size={14}
            color={isUser ? (isDark ? "#ffffff" : "#0a0a0a") : "#8b5cf6"}
          />
          <Text style={[s.role, isUser && s.roleUser, isDark && s.textWhite]}>{isUser ? t("chat.role.you") : t("chat.role.assistant")}</Text>
          {message.model && (
            <Text style={[s.modelTag, isDark && s.modelTagDark]} numberOfLines={1}>
              {boundForDisplay(message.model.modelID, 200)}
            </Text>
          )}
          {!isUser && message.modelID && (
            <Text style={[s.modelTag, isDark && s.modelTagDark]} numberOfLines={1}>
              {boundForDisplay(message.modelID, 200)}
            </Text>
          )}
          {/* Message actions are taps in a right-aligned group at the end of the
              header row — "Select text" sits immediately left of "Edit". Nothing
              here is a bubble-wide gesture: a long-press on the bubble competed
              with horizontal scrolling in code blocks and with text selection.
              Labels are explicitly non-selectable so a tap can't be swallowed. */}
          {(onSelectText || onEdit) && (
            <View style={s.actions}>
              {onSelectText && hasSelectableContent(parts) && (
                <TouchableOpacity
                  style={[s.selectChip, isDark && s.selectChipDark]}
                  hitSlop={8}
                  onPress={() => onSelectText(message.id)}
                  testID={`message-select-text-${message.id}`}
                >
                  <Text selectable={false} style={[s.selectChipText, isDark && s.selectChipTextDark]}>
                    {t("session.actions.selectText")}
                  </Text>
                </TouchableOpacity>
              )}
              {isUser && onEdit && (
                <TouchableOpacity
                  style={[s.selectChip, isDark && s.selectChipDark]}
                  hitSlop={8}
                  onPress={() => onEdit(message.id)}
                  testID={`message-edit-${message.id}`}
                >
                  <Text selectable={false} style={[s.selectChipText, isDark && s.selectChipTextDark]}>
                    {t("session.actions.editMessage")}
                  </Text>
                </TouchableOpacity>
              )}
            </View>
          )}
        </View>

        {/* Compaction round indicator: this user message is the round's
            trigger, and it carries no text of its own, so without this the
            whole round would render as an empty bubble. */}
        {compaction ? (
          <View testID="message-compaction-indicator" style={s.compaction}>
            {compaction === "running" ? (
              <ActivityIndicator size="small" color={isDark ? "#a78bfa" : "#8b5cf6"} />
            ) : null}
            <Text
              style={[
                s.compactionText,
                isDark && s.compactionTextDark,
                compaction === "done" && [s.compactionMuted, isDark && s.compactionMutedDark],
                compaction === "failed" && [s.compactionFailed, isDark && s.compactionFailedDark],
              ]}
            >
              {t(`chat.compaction.${compaction}`)}
            </Text>
          </View>
        ) : null}
        {timestamp && (
          <Text style={[s.timestamp, isDark && s.timestampDark]} testID={`message-timestamp-${message.id}`}>
            {timestamp}
          </Text>
        )}

        {/* Image attachments */}
        {imageParts.length > 0 && (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={s.imageRow}
            style={s.imageScroll}
          >
            {imageParts.map((fp) => (
              <View key={fp.id} style={s.imageWrap}>
                <Image source={{ uri: fp.url }} style={s.attachedImage} resizeMode="cover" />
                {fp.filename && (
                  <Text style={[s.imageLabel, isDark && s.imageLabelDark]} numberOfLines={1}>
                    {boundForDisplay(fp.filename, 500)}
                  </Text>
                )}
              </View>
            ))}
          </ScrollView>
        )}

        {/* Non-image file references (workspace files mentioned via @) */}
        {fileParts.length > 0 && (
          <View style={s.fileRow}>
            {fileParts.map((fp) => (
              <FileAttachmentChip key={fp.id} filename={fp.filename || nameOf(fp.url || "")} isDark={isDark} />
            ))}
          </View>
        )}

        {/* Reasoning (collapsible) */}
        {reasoning.length > 0 && <ReasoningBlock text={reasoning} isDark={isDark} />}
        {/* Reasoning (collapsible). In grouped modes the reasoning block
            moves inside the ActivityGroup below the text (issue #320). */}
        {!grouped && reasoning.length > 0 && <ReasoningBlock text={reasoning} isDark={isDark} />}

        {/* Message text */}
        {text.length > 0 &&
          (isUser ? (
            // Android: inline selection in a list row is unreliable (RN#46999)
            // and competes with the bubble's long-press, so user text selects
            // through the "Select text" sheet. iOS has no such conflict.
            // Bare URLs in user text linkify through LinkifiedText (issue
            // #284) — same open/copy treatment as assistant markdown links.
            <LinkifiedText text={text} style={[s.messageText, isDark && s.textWhite]} selectable={Platform.OS === "ios"} isDark={isDark} />
          ) : (
            <View style={s.markdownWrap}>
              <Markdown live={live}>{text}</Markdown>
            </View>
          ))}

        {/* Tool calls. Grouped modes fold reasoning + tools into one
            ActivityGroup (issue #320); the direct path below is the
            pre-#320 rendering, unchanged. */}
        {grouped ? (
          <ActivityGroup
            parts={parts}
            reasoning={reasoning}
            toolParts={toolParts}
            isDark={isDark}
            variant={presentation === "chip" ? "chip" : "group"}
            expanded={activityExpanded}
            onToggle={() => onToggleActivity?.(message.id)}
            live={live}
          />
        ) : (
          <>
            {visibleTools.map((tool) => (
              <ToolCallCard key={tool.id} tool={tool} isDark={isDark} />
            ))}
            {visibleTools.length < toolParts.length && (
              <TouchableOpacity
                style={s.toolShowMore}
                onPress={() => setToolWindows((w) => w + 1)}
                testID="tool-cards-show-more"
                hitSlop={8}
              >
                <Text style={[s.toolShowMoreText, isDark && s.toolShowMoreTextDark]}>
                  {`Show more tool calls (${toolParts.length - visibleTools.length} more)`}
                </Text>
              </TouchableOpacity>
            )}
          </>
        )}

        {/* Run-level failure (assistant message carries `error` when the agent
            errored out — provider failure, aborted stream, etc.). Without this
            an errored run looked identical to a successful one when reading
            history; the live case is covered by the session error banner. */}
        {message.error?.message && (
          <View style={[s.errorBlock, isDark && s.errorBlockDark]}>
            {/* Bounded split rendering (issue #335): provider error strings
                can be arbitrarily long; chunks keep each measure bounded.
                Bounded mount batch (issue #345): chunks window like the
                other prose surfaces instead of mounting all at once. */}
            {chunkText(message.error.message)
              .slice(0, MAX_INITIAL_CHUNKS * errorWindows)
              .map((chunk, index) => (
                <Text key={index} style={[s.errorBlockText, isDark && s.errorBlockTextDark]} selectable={Platform.OS === "ios"}>
                  {chunk}
                </Text>
              ))}
            {chunkText(message.error.message).length > MAX_INITIAL_CHUNKS * errorWindows && (
              <TouchableOpacity onPress={() => setErrorWindows((w) => w + 1)} testID="error-show-more" hitSlop={8}>
                <Text style={[s.toolShowMoreText, isDark && s.toolShowMoreTextDark]}>Show more</Text>
              </TouchableOpacity>
            )}
          </View>
        )}

        {/* Tokens/cost for assistant messages */}
        {!isUser && message.tokens && (
          <Text style={[s.tokens, isDark && s.tokensDark]}>
            {message.tokens.input + message.tokens.output} tokens
            {message.cost ? ` · $${message.cost.toFixed(4)}` : ""}
          </Text>
        )}

        {/* Relative creation time at the bottom of the bubble content, for
            both roles. Guarded: a message without a real created timestamp
            would otherwise render as the epoch date. */}
        {message.time?.created ? (
          <Text style={[s.time, isDark && s.timeDark]}>{formatTime(message.time.created, t)}</Text>
        ) : null}
      </View>
    )
  },
  (prev, next) => {
    // Only re-render if message content actually changed
    // This prevents completed messages from re-rendering during streaming.
    // The store replaces changed messages/parts with NEW object references,
    // so a reference-equality sweep over every part catches every real change
    // (including tool parts, which have no `.text`) while still skipping
    // unchanged (completed) messages during other messages' streaming.
    if (prev.message !== next.message) return false
    if (prev.isDark !== next.isDark) return false
    if (prev.showTimestamp !== next.showTimestamp) return false
    if (prev.timestampLocale !== next.timestampLocale) return false
    if (prev.onSelectText !== next.onSelectText) return false
    if (prev.onEdit !== next.onEdit) return false
    // The compaction indicator flips running -> done/failed when the summary
    // settles, long after the message itself stopped changing.
    if (prev.compaction !== next.compaction) return false
    // Chat display mode + group expansion (issue #320): a mode switch or a
    // group toggle must re-render even when parts are unchanged. The group
    // summary itself derives from parts, covered by the sweep below.
    if ((prev.displayMode ?? "full") !== (next.displayMode ?? "full")) return false
    if (!!prev.activityExpanded !== !!next.activityExpanded) return false
    if (prev.onToggleActivity !== next.onToggleActivity) return false
    // parts is optional (row-level subscription supplies it when omitted); both
    // sides share the same style here, so undefined == undefined short-circuits.
    const prevParts = prev.parts ?? EMPTY_PARTS
    const nextParts = next.parts ?? EMPTY_PARTS
    if (prevParts.length !== nextParts.length) return false
    for (let i = 0; i < prevParts.length; i++) {
      if (prevParts[i] !== nextParts[i]) return false
    }
    return true
  },
)

const s = StyleSheet.create({
  bubble: { marginBottom: 16, padding: 12, borderRadius: 12, maxWidth: "100%" },
  user: { backgroundColor: "#f5f5f5", marginLeft: 32 },
  userDark: { backgroundColor: "#1a1a1a" },
  assistant: { backgroundColor: "#f0f0ff" },
  assistantDark: { backgroundColor: "#1a1a2e" },

  compaction: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginTop: 4,
  },
  compactionText: { fontSize: 12, color: "#8b5cf6" },
  compactionTextDark: { color: "#a78bfa" },
  compactionMuted: { color: "#999999" },
  compactionMutedDark: { color: "#666666" },
  compactionFailed: { color: "#f97316" },
  compactionFailedDark: { color: "#fb923c" },

  header: { flexDirection: "row", alignItems: "center", gap: 6, marginBottom: 8 },
  role: { fontSize: 13, fontWeight: "600", color: "#666666" },
  roleUser: { color: "#0a0a0a" },
  textWhite: { color: "#ffffff" },
  timestamp: { alignSelf: "flex-end", marginTop: -4, marginBottom: 6, fontSize: 11, color: "#737373" },
  timestampDark: { color: "#a3a3a3" },

  actions: {
    // Pushes the group to the right edge of the header row; the chips inside it
    // stay adjacent in source order (Select text, then Edit).
    marginLeft: "auto",
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 0,
  },
  selectChip: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: "#d4d4d4",
    flexShrink: 0,
  },
  selectChipDark: { borderColor: "#404040" },
  selectChipText: { fontSize: 11, color: "#525252" },
  selectChipTextDark: { color: "#d4d4d4" },

  modelTag: {
    fontSize: 11,
    color: "#999999",
    backgroundColor: "#e5e5e5",
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
    overflow: "hidden",
  },
  modelTagDark: { backgroundColor: "#2a2a2a", color: "#888888" },

  messageText: { fontSize: 15, lineHeight: 22, color: "#0a0a0a" },
  markdownWrap: { marginHorizontal: -4 },
  toolShowMore: { paddingHorizontal: 12, paddingVertical: 8, alignItems: "center" },
  toolShowMoreText: { fontSize: 12, color: "#8b5cf6", fontWeight: "600" },
  toolShowMoreTextDark: { color: "#a78bfa" },

  tokens: { fontSize: 11, color: "#999999", marginTop: 8 },
  tokensDark: { color: "#666666" },

  time: { fontSize: 11, color: "#999999", marginTop: 8 },
  timeDark: { color: "#666666" },

  // Run-level error block inside an assistant bubble
  errorBlock: {
    marginTop: 8,
    padding: 10,
    borderRadius: 8,
    backgroundColor: "#fef2f2",
    borderWidth: 1,
    borderColor: "#fecaca",
  },
  errorBlockDark: { backgroundColor: "#3b1212", borderColor: "#7f1d1d" },
  errorBlockText: { color: "#b91c1c", fontSize: 13 },
  errorBlockTextDark: { color: "#fca5a5" },

  // Images
  imageScroll: { marginBottom: 8 },
  imageRow: { gap: 8 },
  fileRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
    marginBottom: 8,
  },
  imageWrap: { alignItems: "center" },
  attachedImage: {
    width: Math.min(200, SCREEN_WIDTH * 0.5),
    height: Math.min(200, SCREEN_WIDTH * 0.5),
    borderRadius: 8,
    backgroundColor: "#e5e5e5",
  },
  imageLabel: { fontSize: 10, color: "#666666", marginTop: 2, maxWidth: 200 },
  imageLabelDark: { color: "#888888" },
})
