/**
 * Research: the laptop's own notes on the names it follows, worst first.
 * They are conditions that hold now, with no date of their own, so nothing
 * here says "new". The alerts cover the active domain only; the others are
 * listed, because there is nothing to switch to.
 */
import { useState } from 'react';
import { Pressable, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import Card from '../components/Card';
import Chip from '../components/Chip';
import EmptyState from '../components/EmptyState';
import MaskedText from '../components/MaskedText';
import SectionHeader from '../components/SectionHeader';
import DocScreen from '../docs/DocScreen';
import type { ResearchDoc } from '../docs/types';
import { InvestingSkeleton, Note } from '../investing/parts';
import { heldTickers } from '../investing/queries';
import {
  type Alert,
  alertGroups,
  alertTitle,
  holdingFor,
  isLong,
  SEVERITIES,
  type Severity,
} from '../investing/view';
import { useAppNavigation } from '../navigation/types';
import { useMask } from '../privacy';
import { layout, makeStyles, space, useTheme } from '../theme';
import { dateLabel } from '../wealth/math';
import { useMirror } from '../wealth/useMirror';

const TONE = { high: 'expense', med: 'warning', low: 'neutral' } as const;

export default function ResearchScreen() {
  return (
    <DocScreen title="Research" doc="research" skeleton={<InvestingSkeleton rows={[1, 4, 4]} />}>
      {(data) => <Body data={data} />}
    </DocScreen>
  );
}

type Domain = ResearchDoc['domains'][number];
const domainName = (d: Domain) => d.title ?? d.domain;
const domainFacts = (d: Domain) =>
  [`${d.count} ${d.count === 1 ? 'name' : 'names'} covered`, d.as_of ? `as of ${dateLabel(d.as_of)}` : '']
    .filter(Boolean)
    .join(' · ');

function Body({ data }: { data: ResearchDoc }) {
  const { type } = useTheme();
  const { data: held } = useMirror(heldTickers);
  if (!data.active) {
    return <EmptyState icon="🔬" title="No research set up" message="Add a research file on your laptop to see its notes here." />;
  }
  const { counts } = data;
  const active = data.domains.find((d) => d.domain === data.active);
  const others = data.domains.filter((d) => d.domain !== data.active);
  const groups = alertGroups(data.alerts);
  const shown = groups.reduce((n, g) => n + g.alerts.length, 0);

  return (
    <>
      <Text style={type.h1} accessibilityRole="header">{active ? domainName(active) : data.active}</Text>
      {active ? <Text style={[type.small, { marginTop: 2 }]}>{domainFacts(active)}</Text> : null}
      {shown === 0 ? (
        <EmptyState icon="🔬" title="Nothing flagged" message="The laptop's research has no alerts right now." />
      ) : (
        <>
          <Counts counts={counts} />
          <Note>
            {`Notes from your laptop's research, not advice.${counts.total > shown ? ` Showing ${shown} of ${counts.total}, most serious first.` : ''}`}
          </Note>
          {groups.map((g) => (
            <View key={g.key}>
              <SectionHeader label={g.label} />
              <Card padded={false}>
                {g.alerts.map((a, i) => (
                  <AlertRow
                    // Position too: one ticker can have two alerts of a type.
                    key={`${a.ticker}:${a.type}:${i}`}
                    alert={a}
                    label={g.label}
                    holdingId={holdingFor(held, a.ticker)}
                    first={i === 0}
                  />
                ))}
              </Card>
            </View>
          ))}
        </>
      )}
      {others.length > 0 ? <Others domains={others} /> : null}
    </>
  );
}

function Counts({ counts }: { counts: ResearchDoc['counts'] }) {
  const { type } = useTheme();
  const styles = useStyles();
  const n: Record<Severity, number> = { high: counts.high, med: counts.med, low: counts.low };
  return (
    <Card style={{ marginTop: space(4) }}>
      <View
        accessible
        accessibilityLabel={`${SEVERITIES.map((s) => `${n[s.key]} ${s.label.toLowerCase()}`).join(', ')}. ${counts.held} on what you own.`}>
        <View style={styles.counts}>
          {SEVERITIES.map((s) => (
            <View key={s.key} style={styles.count}>
              <Text style={[type.h1, styles.figure]}>{n[s.key]}</Text>
              <Text style={type.small}>{s.label}</Text>
            </View>
          ))}
        </View>
        {counts.held > 0 ? (
          <Text style={[type.small, styles.held]}>{`${counts.held} on what you own`}</Text>
        ) : null}
      </View>
    </Card>
  );
}

function AlertRow({
  alert: a,
  label,
  holdingId,
  first,
}: {
  alert: Alert;
  label: string;
  holdingId: number | null;
  first: boolean;
}) {
  const { type } = useTheme();
  const styles = useStyles();
  const { say } = useMask();
  const { fontScale } = useWindowDimensions();
  const navigation = useAppNavigation();
  const [open, setOpen] = useState(false);
  const long = isLong(a.message, fontScale);
  const folds = long || holdingId != null;
  const who = a.ticker ?? a.name ?? 'Portfolio';
  const name = a.ticker && a.name && a.name !== a.ticker ? a.name : null;
  const title = alertTitle(a.type);

  return (
    <View style={!first && styles.divider}>
      <Pressable
        onPress={() => setOpen((o) => !o)}
        disabled={!folds}
        accessibilityRole={folds ? 'button' : undefined}
        accessibilityState={folds ? { expanded: open } : undefined}
        accessibilityLabel={[`${label} severity`, who, name, a.held ? 'you own this' : null, title, say(a.message)]
          .filter(Boolean)
          .join('. ')}
        style={({ pressed }) => [styles.alert, pressed && styles.pressed]}>
        <View style={styles.alertTop}>
          <Text style={[type.h2, styles.who]} numberOfLines={2}>{who}</Text>
          <Chip label={label} tone={TONE[a.severity]} small />
          {folds ? <Text style={[styles.chevron, open && styles.chevronOpen]}>›</Text> : null}
        </View>
        {name || a.held ? (
          <Text style={type.small}>{[name, a.held ? 'You own this' : null].filter(Boolean).join(' · ')}</Text>
        ) : null}
        <Text style={[type.body, styles.title]}>{title}</Text>
        <MaskedText style={type.small} numberOfLines={long && !open ? 2 : undefined}>
          {a.message}
        </MaskedText>
      </Pressable>
      {open && holdingId != null ? (
        <Pressable
          onPress={() => {
            if (navigation.isFocused()) navigation.push('Holding', { holdingId });
          }}
          accessibilityRole="button"
          accessibilityLabel={`View ${who} holding`}
          style={({ pressed }) => [styles.view, pressed && styles.pressed]}>
          <Text style={styles.viewText}>View holding</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function Others({ domains }: { domains: Domain[] }) {
  const { type } = useTheme();
  const styles = useStyles();
  return (
    <>
      <SectionHeader label="Other research" />
      <Card padded={false}>
        {domains.map((d, i) => (
          <View key={d.domain} accessible style={[styles.alert, i > 0 && styles.divider]}>
            <Text style={type.body}>{domainName(d)}</Text>
            <Text style={type.small}>{domainFacts(d)}</Text>
          </View>
        ))}
      </Card>
      <Note>Alerts come from the active research only. Change which one is active on your laptop.</Note>
    </>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  counts: { flexDirection: 'row' },
  count: { flex: 1, alignItems: 'center' },
  figure: { fontVariant: ['tabular-nums'] },
  held: { textAlign: 'center', marginTop: space(2) },
  divider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
  pressed: { opacity: 0.6 },
  alert: { paddingHorizontal: layout.cardPad, paddingVertical: space(3) },
  alertTop: { flexDirection: 'row', alignItems: 'center' },
  who: { flex: 1, minWidth: 0, paddingRight: space(3) },
  title: { marginTop: space(1), marginBottom: 2 },
  chevron: { fontSize: 20, color: colors.textFaint, marginLeft: space(2) },
  chevronOpen: { transform: [{ rotate: '90deg' }] },
  view: {
    minHeight: layout.minTouch,
    justifyContent: 'center',
    alignSelf: 'flex-start',
    paddingHorizontal: layout.cardPad,
  },
  viewText: { fontSize: 15, fontWeight: '600', color: colors.link },
}));
