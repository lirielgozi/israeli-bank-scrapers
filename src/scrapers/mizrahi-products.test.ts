import fixture from './fixtures/mizrahi-products';
import {
  parseMizrahiDeposits,
  parseMizrahiDepositsOrReason,
  parseMizrahiMortgage,
  parseMizrahiMortgageOrReason,
} from './mizrahi-products';

describe('Mizrahi verified source composition', () => {
  test('one mortgage parent preserves six tracks, repeated labels and unknown binding/date/total', () => {
    const m = parseMizrahiMortgage(fixture.mortgage.headers, fixture.mortgage.rows)!;
    expect(m.tracks).toHaveLength(6);
    expect(m.tracks.filter(t => t.name === 'מסלול בדיקה ג')).toHaveLength(4);
    expect(m.tracks[0]).toEqual({
      name: 'מסלול בדיקה א',
      balance: 20501.11,
      currency: 'ILS',
      actualInterestRatePercent: 3.125,
    });
    expect([m.accountBinding, m.bankAsOf, m.headerTotal]).toEqual([null, null, null]);
    expect(m.tracks.every(t => !('id' in t))).toBe(true);
  });
  test('ambiguous headers, empty rows and non-ILS amounts are unavailable', () => {
    expect(parseMizrahiMortgage([...fixture.mortgage.headers, 'יתרת המסלול'], fixture.mortgage.rows)).toBeNull();
    expect(parseMizrahiMortgage(fixture.mortgage.headers, [])).toBeNull();
    for (const amount of ['20,501.11 USD', '20,501.11', '20,50 ₪', '-50 ₪']) {
      expect(parseMizrahiMortgage(fixture.mortgage.headers, [['', 'מסלול', amount, '3%']])).toBeNull();
    }
  });
  test('deposit valuation retains decimals separately from rounded accumulation; unknown date is not collection date', () => {
    const d = parseMizrahiDeposits(
      fixture.deposits.activeFilter,
      fixture.deposits.records.map(r => r.fields),
    )!;
    expect(d.records).toHaveLength(2);
    expect(d.records[0]).toEqual({
      accumulated: 12345,
      valuation: 12356.78,
      currency: 'ILS',
      interestRatePercent: 2.13,
      firstDepositDate: '2028-04-03',
      maturityDate: '2029-04-03',
    });
    expect([d.total, d.bankAsOf, d.accountBinding]).toEqual([null, null, null]);
    expect(d.records.every(r => !('syntheticId' in r))).toBe(true);
  });
  test('filter completeness and verified currency required; unavailable optional dates/rates stay null', () => {
    const fields = fixture.deposits.records.map(r => ({ ...r.fields }));
    expect(parseMizrahiDeposits('הכל (3)', fields)).toBeNull();
    expect(parseMizrahiDeposits('הכל (0)', [])).toBeNull();
    fields[0]['מועד פירעון'] = '31/02/2029';
    fields[0]['שיעור ריבית'] = 'לא ידוע';
    const d = parseMizrahiDeposits('הכל (2)', fields)!;
    expect(d.records[0].maturityDate).toBeNull();
    expect(d.records[0].interestRatePercent).toBeNull();
    fields[0]['שיערוך ליום עסקים נוכחי'] = '$12356.78';
    expect(parseMizrahiDeposits('הכל (2)', fields)).toBeNull();
  });
});

describe('Mizrahi unavailable reasons from parsing', () => {
  const { headers, rows } = fixture.mortgage;
  const fields = () => fixture.deposits.records.map(r => ({ ...r.fields }));
  const mortgage = (h: string[], r: string[][]) => parseMizrahiMortgageOrReason(h, r);
  const deposits = (filter: string, f: Array<Record<string, string>>) => parseMizrahiDepositsOrReason(filter, f);

  test('a successful parse is the same observation as before, with a null reason', () => {
    expect(mortgage(headers, rows)).toEqual({ value: parseMizrahiMortgage(headers, rows), reason: null });
    expect(mortgage(headers, rows).value?.tracks).toHaveLength(6);
    expect(deposits('הכל (2)', fields())).toEqual({ value: parseMizrahiDeposits('הכל (2)', fields()), reason: null });
    expect(deposits('הכל (2)', fields()).value?.records).toHaveLength(2);
  });
  test('mortgage-headers-mismatch', () => {
    expect(mortgage(['', 'שם המסלול', 'יתרה', 'ריבית בפועל'], rows)).toEqual({
      value: null,
      reason: 'mortgage-headers-mismatch',
    });
  });
  test('mortgage-headers-ambiguous', () => {
    expect(mortgage([...headers, 'יתרת המסלול'], rows).reason).toBe('mortgage-headers-ambiguous');
  });
  test('mortgage-no-rows', () => {
    expect(mortgage(headers, []).reason).toBe('mortgage-no-rows');
  });
  test('mortgage-too-many-rows', () => {
    expect(mortgage(headers, Array<string[]>(101).fill(rows[0])).reason).toBe('mortgage-too-many-rows');
  });
  test('mortgage-row-name-invalid', () => {
    expect(mortgage(headers, [['', '', '20,501.11 ₪', '3%']]).reason).toBe('mortgage-row-name-invalid');
    expect(mortgage(headers, [['', 'א'.repeat(201), '20,501.11 ₪', '3%']]).reason).toBe('mortgage-row-name-invalid');
  });
  test('mortgage-row-balance-invalid', () => {
    for (const amount of ['20,501.11 USD', '20,501.11', '20,50 ₪', '-50 ₪'])
      expect(mortgage(headers, [['', 'מסלול', amount, '3%']])).toEqual({
        value: null,
        reason: 'mortgage-row-balance-invalid',
      });
  });
  test('deposits-filter-invalid', () => {
    expect(deposits('פעילים (2)', fields()).reason).toBe('deposits-filter-invalid');
    expect(deposits('', fields()).reason).toBe('deposits-filter-invalid');
  });
  test('deposits-count-mismatch', () => {
    expect(deposits('הכל (3)', fields()).reason).toBe('deposits-count-mismatch');
  });
  test('deposits-no-cards', () => {
    expect(deposits('הכל (0)', []).reason).toBe('deposits-no-cards');
  });
  test('deposits-too-many-cards', () => {
    expect(deposits('הכל (101)', Array<Record<string, string>>(101).fill(fields()[0])).reason).toBe(
      'deposits-too-many-cards',
    );
  });
  test('deposits-amount-invalid', () => {
    const bad = fields();
    bad[0]['שיערוך ליום עסקים נוכחי'] = '$12356.78';
    expect(deposits('הכל (2)', bad)).toEqual({ value: null, reason: 'deposits-amount-invalid' });
    const missing: Array<Record<string, string>> = fields();
    delete missing[1]['צברת עד כה'];
    expect(deposits('הכל (2)', missing).reason).toBe('deposits-amount-invalid');
  });
});
