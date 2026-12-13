import { describe, it, expect } from 'vitest';
import { resolvePlanPolicy, computeBillingForecast } from '../packages/core/src/billing.js';

describe('Billing Policy Engine & Forecast', () => {
  it('resolves verified Dec 2026 Free Plan rules accurately', () => {
    const freeNoCard = resolvePlanPolicy('Free', false);
    expect(freeNoCard.oneTimeCreditCents).toBe(100);
    expect(freeNoCard.monthlyAllowanceCents).toBe(0);

    const freeWithCard = resolvePlanPolicy('Free', true);
    expect(freeWithCard.monthlyAllowanceCents).toBe(500);
    expect(freeWithCard.spritesCreditCents).toBe(3000);
    expect(freeWithCard.autoUpgradeToPaid).toBe(false);

    const payg = resolvePlanPolicy('Pay As You Go', true);
    expect(payg.planCode).toBe('pay_as_you_go');
  });

  it('computes integer-cents month-end forecast and credit exhaustion date', () => {
    const forecast = computeBillingForecast({
      periodStart: '2026-12-01T00:00:00.000Z',
      periodEnd: '2027-01-01T00:00:00.000Z',
      usageCents: 250, // $2.50 in 10 days -> $0.25/day
      creditBalanceCents: 250, // $2.50 left -> 10 days left
      now: new Date('2026-12-11T00:00:00.000Z'),
      dataSource: 'official',
    });

    expect(forecast.dailyAvgCents).toBe(25);
    expect(forecast.projectedMonthEndCents).toBe(775); // 31 * 25 cents
    expect(forecast.estimatedExhaustionDate).toBe('2026-12-21');
    expect(forecast.confidence).toBe('forecast');
  });

  it('preserves unavailable confidence when upstream billing is unavailable', () => {
    const forecast = computeBillingForecast({
      periodStart: '2026-12-01T00:00:00.000Z',
      periodEnd: '2027-01-01T00:00:00.000Z',
      usageCents: 0,
      creditBalanceCents: 0,
      now: new Date('2026-12-11T00:00:00.000Z'),
      dataSource: 'unavailable',
    });
    expect(forecast.confidence).toBe('unavailable');
  });
});
