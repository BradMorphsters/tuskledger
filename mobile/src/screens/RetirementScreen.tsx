/**
 * Retirement: the laptop's projection. When it was made from the STARTING
 * assumptions (RetirementDoc.uses_default_inputs) it is not the owner's
 * plan: the screen says so first, lists what was assumed, and gives no
 * verdict. From the owner's own saved inputs it shows the verdict too.
 */
import { Text, View } from 'react-native';
import Card from '../components/Card';
import MaskedText from '../components/MaskedText';
import MoneyText from '../components/MoneyText';
import ProgressBar from '../components/ProgressBar';
import SectionHeader from '../components/SectionHeader';
import DocScreen from '../docs/DocScreen';
import type { RetirementDoc } from '../docs/types';
import { moneyLasts, rateLabel, retirementOutlook, sensitivityRows } from '../planning/math';
import { Note, PlanningSkeleton, StatCard } from '../planning/parts';
import RetirementChart from '../planning/RetirementChart';
import { useMask } from '../privacy';
import { formatCurrencyWhole, layout, makeStyles, space, useTheme } from '../theme';

export default function RetirementScreen() {
  return (
    <DocScreen
      title="Retirement"
      doc="retirement"
      skeleton={<PlanningSkeleton header={false} cards={[130, 400, 270, 150]} />}>
      {(data) => <Projection doc={data} />}
    </DocScreen>
  );
}

function Projection({ doc }: { doc: RetirementDoc }) {
  const { type } = useTheme();
  const { inputs: i, summary: s } = doc;
  const defaults = doc.uses_default_inputs;
  const outlook = retirementOutlook(doc, formatCurrencyWhole);
  const yearly = (n: number) => `${formatCurrencyWhole(n)} a year`;
  return (
    <>
      {defaults ? <Banner /> : null}

      <SectionHeader label={defaults ? 'Starting assumptions used' : 'Your inputs from the laptop'} topGap={defaults} />
      <StatCard
        lines={[
          { label: 'Age now', value: `Age ${i.current_age}` },
          { label: 'Retiring at', value: `Age ${i.retirement_age}` },
          { label: 'Spending in retirement', value: yearly(i.desired_annual_income) },
          defaults ? { label: 'Pension and Social Security', value: 'None' } : null,
          { label: 'Return until retirement', value: rateLabel(i.return_rate), note: 'A year, after inflation' },
          { label: 'Return in retirement', value: rateLabel(i.retirement_return_rate), note: 'A year, after inflation' },
          { label: 'Invested today', value: formatCurrencyWhole(s.current_assets), note: 'From your accounts' },
          {
            label: 'Added until retirement',
            value: yearly(i.annual_contribution),
            note: i.contribution_source === 'auto-detected'
              ? 'Estimated from the last 12 months of deposits into investment accounts. Payroll 401(k) money may be missing.'
              : undefined,
          },
        ]}
      />

      <SectionHeader label={defaults ? 'What those assumptions give' : 'Projection'} />
      <Card>
        <Text style={type.small}>{`Projected balance at ${i.retirement_age}, in today's dollars`}</Text>
        <MoneyText value={s.projected_balance} size="hero" whole style={{ marginTop: space(1), marginBottom: space(4) }} />
        <RetirementChart doc={doc} />
      </Card>
      <View style={{ marginTop: space(3) }}>
        <StatCard
          lines={[
            {
              label: 'The money lasts',
              value: moneyLasts(doc),
              note: `Spending ${yearly(i.desired_annual_income)} from ${i.retirement_age}`,
            },
            {
              label: 'Yearly income it supports',
              value: formatCurrencyWhole(s.sustainable_income),
              note: `Taking out ${rateLabel(i.withdrawal_rate)} of the balance at ${i.retirement_age}`,
            },
            {
              label: 'Balance that spending needs',
              value: formatCurrencyWhole(s.effective_fi_number),
              note: `At the same ${rateLabel(i.withdrawal_rate)}`,
            },
          ]}
        />
      </View>
      {outlook.length > 0 ? (
        <>
          <SectionHeader label="Where that leaves you" />
          <StatCard lines={outlook} />
        </>
      ) : null}
      <Note>One steady path with the same return every year. Real markets vary, and this shows no odds of success.</Note>

      <Sensitivity doc={doc} />
      <Note>
        {defaults
          ? "Your plan is set on the laptop's Retirement page. Answers kept only in its browser don't reach this screen."
          : "Change your plan on the laptop's Retirement page."}
      </Note>
    </>
  );
}

function Banner() {
  const { colors, type } = useTheme();
  const styles = useStyles();
  return (
    <View style={styles.banner} accessible>
      <Text style={[type.h2, { color: colors.warning }]}>This isn't your own plan</Text>
      <Text style={[type.body, { marginTop: space(1.5) }]}>
        These figures use the standard starting assumptions, because the laptop hasn't sent any answers of your own. Only the amount invested and the yearly contribution come from your accounts.
      </Text>
    </View>
  );
}

function Sensitivity({ doc }: { doc: RetirementDoc }) {
  const { colors, type } = useTheme();
  const styles = useStyles();
  const { say } = useMask();
  const rows = sensitivityRows(doc);
  if (rows.length === 0) return null;
  return (
    <>
      <SectionHeader label="If returns were different" />
      <Card>
        <Text style={type.small}>{`Balance at ${doc.inputs.retirement_age} for each yearly return until then, everything else the same`}</Text>
        {rows.map((r) => {
          const income = `Supports ${formatCurrencyWhole(r.income)} a year${r.used ? ' · used above' : ''}`;
          return (
            <View
              key={r.rate}
              style={styles.row}
              accessible
              accessibilityLabel={say(`${rateLabel(r.rate)} return: ${formatCurrencyWhole(r.balance)}. ${income}`)}>
              <View style={styles.line}>
                <MaskedText style={[type.body, styles.rate, r.used && styles.used]}>{rateLabel(r.rate)}</MaskedText>
                <MoneyText value={r.balance} size="title" whole />
              </View>
              <ProgressBar
                progress={r.share}
                color={r.used ? colors.accent : colors.textFaint}
                height={6}
                style={{ marginVertical: space(1.5) }}
              />
              <MaskedText style={type.small}>{income}</MaskedText>
            </View>
          );
        })}
      </Card>
    </>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  banner: {
    padding: space(4),
    borderRadius: layout.cardRadius,
    borderWidth: 1,
    borderColor: colors.warning,
    backgroundColor: colors.warningBg,
  },
  row: { marginTop: space(4) },
  line: { flexDirection: 'row', alignItems: 'baseline', gap: space(3) },
  rate: { flex: 1, minWidth: 0, fontVariant: ['tabular-nums'] },
  used: { fontWeight: '700' },
}));
