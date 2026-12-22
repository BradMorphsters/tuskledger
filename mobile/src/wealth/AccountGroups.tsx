/**
 * Every account, grouped as accountsBreakdown() groups them. Groups are
 * open; closed accounts stay folded until asked for.
 *
 * The sparklines come from the laptop's account_history document. A group
 * makes room for them only if one of its accounts has a line to draw.
 */
import { useMemo, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import AccountRow from '../components/AccountRow';
import Card from '../components/Card';
import MoneyText from '../components/MoneyText';
import SectionHeader from '../components/SectionHeader';
import type { AccountBreakdownGroup } from '../db/queries';
import { useDoc } from '../docs/store';
import { accountSparks } from '../investing/view';
import { useMask } from '../privacy';
import { formatCurrency, layout, makeStyles, space, useTheme } from '../theme';
import { repeatedNames, staleDays } from './math';

interface Props {
  groups: AccountBreakdownGroup[];
  institutions: Map<number, string>;
  onOpen(accountId: number, title: string): void;
}

export default function AccountGroups({ groups, institutions, onOpen }: Props) {
  const { type } = useTheme();
  const repeated = useMemo(
    () => repeatedNames(groups.flatMap((g) => g.items.map((a) => a.name))),
    [groups],
  );
  const { data: accountHistory } = useDoc('account_history');
  const sparks = useMemo(() => accountSparks(accountHistory), [accountHistory]);
  const open = groups.filter((g) => g.key !== 'closed').reduce((n, g) => n + g.items.length, 0);

  return (
    <>
      <SectionHeader label="Accounts" right={<Text style={type.small}>{open}</Text>} />
      <View style={{ gap: space(3) }}>
        {groups.map((g) => (
          <Group
            key={g.key}
            group={g}
            repeated={repeated}
            sparks={sparks}
            institutions={institutions}
            onOpen={onOpen}
          />
        ))}
      </View>
    </>
  );
}

function Group({
  group,
  repeated,
  sparks,
  institutions,
  onOpen,
}: Omit<Props, 'groups'> & {
  group: AccountBreakdownGroup;
  repeated: Set<string>;
  sparks: Map<number, (number | null)[]>;
}) {
  const { type } = useTheme();
  const styles = useStyles();
  const { say } = useMask();
  const closed = group.key === 'closed';
  const manual = group.key.startsWith('manual-');
  const liability = group.side === 'liability';
  const [expanded, setExpanded] = useState(!closed);
  // Manual entries have ids of their own, which can match an account's.
  const hasSparks = !manual && !closed && group.items.some((a) => sparks.has(a.id));
  const total = liability && group.subtotal !== 0 ? -group.subtotal : group.subtotal;

  const rows = expanded && (
    <View style={styles.rows}>
      {group.items.map((a) => {
        const bank = manual ? undefined : institutions.get(a.id);
        return (
          <AccountRow
            key={a.id}
            name={a.name}
            institution={bank && bank !== a.name ? bank : null}
            mask={repeated.has(a.name.trim().toLowerCase()) ? a.mask : null}
            balance={a.current_balance}
            liability={liability}
            staleDays={manual || closed ? null : staleDays(a.updated_at)}
            closedAt={closed ? a.closed_at ?? '' : null}
            spark={hasSparks ? sparks.get(a.id) ?? null : undefined}
            onPress={manual ? undefined : () => onOpen(a.id, a.name)}
          />
        );
      })}
    </View>
  );

  if (closed) {
    return (
      <Card padded={false}>
        <Pressable
          onPress={() => setExpanded((e) => !e)}
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          accessibilityLabel={`Closed accounts, ${group.items.length}`}
          style={({ pressed }) => [styles.header, pressed && { opacity: 0.6 }]}>
          <Text style={[type.body, styles.label]}>{group.label}</Text>
          <Text style={type.small}>{group.items.length}</Text>
          <Text style={[styles.chevron, expanded && styles.chevronOpen]}>›</Text>
        </Pressable>
        {rows}
      </Card>
    );
  }
  return (
    <Card padded={false}>
      <View
        accessible
        accessibilityRole="header"
        accessibilityLabel={`${group.label}, ${total < 0 ? (liability ? 'owing ' : 'minus ') : ''}${say(formatCurrency(Math.abs(total)))}`}
        style={styles.header}>
        <Text style={[type.h2, styles.label]} numberOfLines={1}>
          {group.label}
        </Text>
        <MoneyText value={total} size="title" tone={total < 0 ? 'expense' : 'neutral'} />
      </View>
      {rows}
    </Card>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: layout.minTouch + 4,
    paddingHorizontal: layout.cardPad,
    paddingVertical: space(2.5),
  },
  label: { flex: 1, minWidth: 0, paddingRight: space(3) },
  chevron: { fontSize: 18, color: colors.textFaint, marginLeft: space(2) },
  chevronOpen: { transform: [{ rotate: '90deg' }] },
  rows: { paddingHorizontal: layout.cardPad, paddingBottom: space(2) },
}));
