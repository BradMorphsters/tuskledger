/**
 * Ask — Ask Tusk on the phone.
 *
 * Two brains, one chat:
 *   1. The laptop (POST /api/mobile/ask): the full retrieve-then-narrate
 *      assistant — 38 grounded retrievers, the local model narrating only
 *      figures it was handed. Used whenever the laptop is reachable.
 *   2. This phone (ask/intent.ts + ask/local.ts): a small deterministic
 *      parser over the SQLite mirror for the store-aisle questions —
 *      spend by category/merchant/period, balances, net worth, bills,
 *      budget, biggest purchases, loans, goals. Used only when the laptop can't be
 *      reached, and every such answer is labelled "answered on this phone".
 *
 * Read-only, insight-only, like the laptop's Ask panel: there is no action
 * path here and nothing is written back. The conversation is kept in memory
 * only (ask/chatStore.ts): it survives the lock, but not the app.
 */
import { useCallback, useEffect, useMemo, useRef, type RefObject } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  beginQuestion,
  finishQuestion,
  greet,
  hasQuestions,
  markRated,
  setDraft,
  setScrollY,
  useChatStore,
  type Message,
  type Reply,
} from '../ask/chatStore';
import { flagAnswer } from '../ask/flags';
import { parseLocalIntent } from '../ask/intent';
import { answerLocally } from '../ask/local';
import MicButton from '../ask/MicButton';
import Chip from '../components/Chip';
import MaskedText from '../components/MaskedText';
import Screen, { SCREEN_HEADER_HEIGHT } from '../components/Screen';
import { askTusk, AuthError, fetchBriefing, NetworkError } from '../sync/api';
import { laptopAnswers } from '../sync/connect';
import { useSyncStore } from '../sync/manager';
import { layout, makeStyles, radius, space, useTheme } from '../theme';

/** Offline, a question this phone can answer waits this long for the laptop. */
const OFFLINE_WAIT_MS = 1500;

const CAN_ANSWER = 'spending, balances, net worth, bills, budget, loans, goals, investments and retirement';

const SUGGESTIONS = [
  'How much have I spent this month?',
  'What did I spend on groceries last month?',
  'What bills are due?',
  "What's my net worth?",
  'Biggest purchases this month',
  'How am I doing on my budget?',
];

function sourceLabel(source: string, grounded: boolean): string {
  switch (source) {
    case 'ollama': return grounded ? 'Answered on your laptop · grounded in your data' : 'Answered on your laptop';
    case 'retrieval': return 'Answered on your laptop · exact figures from your data';
    case 'guarded': return 'Answered on your laptop · model output replaced with exact figures';
    case 'refusal': return 'Your laptop found nothing in the data that answers this';
    default: return 'Answered on your laptop';
  }
}

/** Closer to the end than this counts as being there. */
const END_SLACK = 40;

/**
 * Follows the end of the list, unless the user has scrolled away from it.
 * Then the place is kept, across a lock too. Only a drag moves it, so the
 * list's own animated scrolls are never mistaken for the user's.
 */
function useKeptScroll(listRef: RefObject<FlatList<Message> | null>) {
  return useMemo(() => {
    let content = 0;
    let view = 0;
    let byHand = false;
    // The rows are drawn in batches; keep placing until there are enough.
    let restore = useChatStore.getState().scrollY;
    const place = () => {
      if (restore == null || view === 0) return;
      listRef.current?.scrollToOffset({ offset: restore, animated: false });
      if (content - view >= restore) restore = null;
    };
    const toEnd = () => {
      byHand = false;
      restore = null;
      listRef.current?.scrollToEnd({ animated: true });
    };
    const listProps = {
      scrollEventThrottle: 100,
      onLayout: (e: LayoutChangeEvent) => {
        view = e.nativeEvent.layout.height;
        place();
      },
      onContentSizeChange: (_w: number, h: number) => {
        content = h;
        if (useChatStore.getState().scrollY == null) toEnd();
        else place();
      },
      onScrollBeginDrag: () => {
        byHand = true;
        restore = null;
      },
      onScroll: (e: NativeSyntheticEvent<NativeScrollEvent>) => {
        if (!byHand) return;
        const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
        const left = contentSize.height - layoutMeasurement.height - contentOffset.y;
        setScrollY(left <= END_SLACK ? null : Math.max(0, contentOffset.y));
      },
    };
    return { listProps, toEnd };
  }, [listRef]);
}

export default function AskScreen() {
  const insets = useSafeAreaInsets();
  const { colors, type, scheme } = useTheme();
  const styles = useStyles();
  const messages = useChatStore((s) => s.messages);
  const text = useChatStore((s) => s.draft);
  const busy = useChatStore((s) => s.busy);
  const epoch = useChatStore((s) => s.epoch);
  const listRef = useRef<FlatList<Message>>(null);
  const { listProps, toEnd } = useKeptScroll(listRef);

  // Greeting: the laptop's proactive briefing when reachable, else a plain
  // hello that says what the phone can answer on its own. Not cancelled on
  // unmount: the store drops it if it no longer fits.
  useEffect(() => {
    if (hasQuestions(useChatStore.getState().messages)) return;
    (async () => {
      try {
        const b = await fetchBriefing();
        if (b?.briefing) {
          greet(epoch, b.briefing, 'laptop');
          return;
        }
      } catch {
        // fall through to the offline greeting
      }
      greet(
        epoch,
        "I can't reach your laptop right now, so I'll answer what I can from this phone's copy: " + CAN_ANSWER + '.',
        'system',
      );
    })();
  }, [epoch]);

  // Everything here goes through the store, never local state: the app may
  // lock, and unmount this screen, before the answer comes.
  const send = useCallback(async (raw?: string) => {
    const question = (raw ?? useChatStore.getState().draft).trim();
    const ticket = beginQuestion(question);
    if (!ticket) return;

    const finish = (reply: Reply) => {
      if (finishQuestion(ticket, reply)) setTimeout(toEnd, 50);
    };

    const intent = parseLocalIntent(question);
    const answerOnPhone = async (why: string) => {
      const a = await answerLocally(intent!);
      finish({
        text: a.answer,
        origin: 'phone',
        basis: a.basis.startsWith('Answered') ? a.basis : `Answered on this phone${why} · ${a.basis}`,
        rows: a.rows,
        q: question,
        intent: intent!.kind,
        source: null,
      });
    };
    try {
      const offline = useSyncStore.getState().status === 'offline';
      if (intent && offline && !(await laptopAnswers(OFFLINE_WAIT_MS))) throw new NetworkError('Offline');
      const r = await askTusk(question, ticket.history);
      // The laptop found nothing grounded, but the phone's own parser knows this one → use it
      // rather than showing a refusal (the laptop's catalog and the phone's overlap but aren't equal).
      if (!r.found && intent && intent.kind !== 'help') {
        try { await answerOnPhone(''); return; } catch { /* fall through to the laptop's text */ }
      }
      finish({
        text: r.answer || "I didn't get an answer back.",
        origin: 'laptop',
        basis: sourceLabel(r.source, r.grounded),
        q: question,
        intent: r.intent,
        source: r.source,
      });
      return;
    } catch (e) {
      const offline = e instanceof NetworkError || e instanceof AuthError;
      if (intent) {
        try {
          await answerOnPhone(offline ? ' (laptop unreachable)' : '');
          return;
        } catch {
          // fall through
        }
      }
      finish({
        origin: 'system',
        text: offline
          ? "I can't reach your laptop, and that one needs it. Try again on your home Wi-Fi or with Tailscale on — or ask about " + CAN_ANSWER + ', which I can answer here.'
          : e instanceof Error ? e.message : 'Something went wrong asking your laptop.',
      });
    }
  }, [toEnd]);

  /**
   * 👍/👎 → the review log. A 👎 offers an optional one-line note ("wrong store",
   * "that's last month's number") because the note is usually the most useful
   * part of the flag when it's reviewed weeks later.
   */
  const rate = useCallback((item: Message, rating: 'up' | 'down') => {
    const submit = async (comment?: string) => {
      markRated(item.id, rating);
      try {
        await flagAnswer({
          question: item.q ?? '',
          answer: item.text,
          rating,
          origin: item.origin === 'phone' ? 'phone' : 'laptop',
          intent: item.intent ?? null,
          source: item.source ?? null,
          comment: comment?.trim() || null,
        });
      } catch {
        // queued or dropped silently — never interrupt the conversation
      }
    };
    if (rating === 'up' || Platform.OS !== 'ios') {
      submit();
      return;
    }
    Alert.prompt(
      'What was off?',
      'Optional — a few words help when this gets reviewed later.',
      [
        { text: 'Skip', onPress: () => submit(), style: 'cancel' },
        { text: 'Flag', onPress: (note?: string) => submit(note) },
      ],
      'plain-text',
    );
  }, []);

  const renderItem = ({ item }: { item: Message }) => {
    const mine = item.who === 'you';
    const ratable = !mine && !item.pending && item.origin !== 'system' && !!item.q;
    return (
      <View style={[styles.bubbleRow, mine && { justifyContent: 'flex-end' }]}>
        <View style={[styles.bubble, mine ? styles.bubbleYou : styles.bubbleTusk, item.origin === 'system' && styles.bubbleSystem]}>
          {item.pending ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: space(2) }}>
              <ActivityIndicator size="small" color={colors.textMuted} />
              <Text style={type.small}>Asking your laptop…</Text>
            </View>
          ) : (
            <>
              {/* Your own words stay as typed; Tusk's figures follow "Hide amounts". */}
              {mine ? (
                <Text style={[type.body, { color: colors.onAccent }]}>{item.text}</Text>
              ) : (
                <MaskedText style={type.body}>{item.text}</MaskedText>
              )}
              {item.rows && item.rows.length > 0 && (
                <View style={styles.rows}>
                  {item.rows.map((r, i) => (
                    <View key={`${r.label}-${i}`} style={styles.row}>
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <Text style={[type.small, { color: colors.text }]} numberOfLines={1}>{r.label}</Text>
                        {r.sub ? <MaskedText style={type.small} numberOfLines={1}>{r.sub}</MaskedText> : null}
                      </View>
                      <MaskedText style={[type.small, styles.tabular, { color: colors.text }]}>{r.value}</MaskedText>
                    </View>
                  ))}
                </View>
              )}
              {item.basis && (
                <Text style={[type.small, { marginTop: space(1.5), color: item.origin === 'phone' ? colors.warning : colors.textFaint, fontSize: 11 }]}>
                  {item.basis}
                </Text>
              )}
              {ratable && (
                <View style={styles.rateRow}>
                  {item.rated ? (
                    <Text style={[type.small, { fontSize: 11, color: colors.textFaint }]}>
                      {item.rated === 'down' ? 'Flagged for review' : 'Thanks'}
                    </Text>
                  ) : (
                    <>
                      <Pressable onPress={() => rate(item, 'up')} hitSlop={8} accessibilityRole="button" accessibilityLabel="Good answer" style={styles.rateBtn}>
                        <Text style={styles.rateGlyph}>👍</Text>
                      </Pressable>
                      <Pressable onPress={() => rate(item, 'down')} hitSlop={8} accessibilityRole="button" accessibilityLabel="Wrong or unhelpful — flag for review" style={styles.rateBtn}>
                        <Text style={styles.rateGlyph}>👎</Text>
                      </Pressable>
                    </>
                  )}
                </View>
              )}
            </>
          )}
        </View>
      </View>
    );
  };

  const showSuggestions = !hasQuestions(messages);

  return (
    <Screen title="Ask Tusk" scroll={false} banner={false}>
      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        keyboardVerticalOffset={Platform.OS === 'ios' ? insets.top + SCREEN_HEADER_HEIGHT : 0}>
        <FlatList
          ref={listRef}
          data={messages}
          keyExtractor={(m) => m.id}
          renderItem={renderItem}
          contentContainerStyle={styles.list}
          {...listProps}
          keyboardShouldPersistTaps="handled"
          ListFooterComponent={
            showSuggestions ? (
              <View style={styles.suggestions}>
                {SUGGESTIONS.map((s) => (
                  <Chip key={s} label={s} small onPress={() => send(s)} />
                ))}
              </View>
            ) : undefined
          }
        />
        <View style={styles.inputRow}>
          <TextInput
            value={text}
            onChangeText={setDraft}
            placeholder="Ask about your money…"
            placeholderTextColor={colors.textFaint}
            style={styles.input}
            returnKeyType="send"
            keyboardAppearance={scheme}
            onSubmitEditing={() => send()}
            editable={!busy}
            multiline
            maxLength={600}
            accessibilityLabel="Question"
          />
          <MicButton disabled={busy} />
          <Pressable
            onPress={() => send()}
            disabled={busy || !text.trim()}
            style={({ pressed }) => [styles.sendBtn, (busy || !text.trim()) && { opacity: 0.4 }, pressed && { opacity: 0.7 }]}
            accessibilityRole="button"
            accessibilityLabel="Send">
            <Text style={styles.sendArrow}>↑</Text>
          </Pressable>
        </View>
        <Text style={styles.footnote}>Insight only — nothing here changes your data.</Text>
      </KeyboardAvoidingView>
    </Screen>
  );
}

const useStyles = makeStyles(({ colors, type }) => ({
  list: {
    paddingHorizontal: layout.screenPad,
    paddingTop: space(2),
    paddingBottom: space(3),
    gap: space(2.5),
  },
  bubbleRow: { flexDirection: 'row' },
  bubble: {
    maxWidth: '88%',
    paddingHorizontal: space(3.5),
    paddingVertical: space(2.5),
    borderRadius: radius.lg,
  },
  bubbleTusk: {
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    borderTopLeftRadius: radius.sm,
  },
  bubbleYou: {
    backgroundColor: colors.accent,
    borderTopRightRadius: radius.sm,
  },
  bubbleSystem: {
    backgroundColor: colors.surfaceElevated,
    borderStyle: 'dashed',
  },
  rows: {
    marginTop: space(2),
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
    paddingTop: space(1.5),
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space(3),
    marginTop: space(1.5),
  },
  tabular: { fontVariant: ['tabular-nums'] },
  rateRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space(3),
    marginTop: space(2),
  },
  rateBtn: {
    minWidth: 32,
    minHeight: 28,
    alignItems: 'center',
    justifyContent: 'center',
    opacity: 0.7,
  },
  rateGlyph: { fontSize: 14 },
  suggestions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: space(2),
    marginTop: space(2),
  },
  inputRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: space(2),
    paddingHorizontal: layout.screenPad,
    paddingTop: space(2),
  },
  input: {
    flex: 1,
    ...type.body,
    maxHeight: 110,
    paddingHorizontal: space(3.5),
    paddingVertical: space(2.5),
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  sendBtn: {
    width: layout.minTouch,
    height: layout.minTouch,
    borderRadius: layout.minTouch / 2,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sendArrow: {
    fontSize: 20,
    fontWeight: '700',
    color: colors.onAccent,
  },
  footnote: {
    ...type.small,
    color: colors.textFaint,
    fontSize: 11,
    textAlign: 'center',
    paddingVertical: space(2),
  },
}));
