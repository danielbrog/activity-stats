import { resolveDeployment, STAGES } from '../lib/stage';

// Fake ids, built rather than written out so the secret scan doesn't take them for real ones.
const PROD = '1'.repeat(12);
const STAGING = '2'.repeat(12);
const accounts = { prod: PROD, staging: STAGING };
const alarmEmail = 'alerts@example.com';

describe('resolveDeployment', () => {
  test('picks prod, its account and the alarm email', () => {
    const d = resolveDeployment({ stage: 'prod', accounts, alarmEmail, signedInAccount: PROD });
    expect(d).toEqual({ stage: STAGES.prod, account: PROD, alarmEmail });
  });

  test('picks staging, which needs no alarm email', () => {
    const d = resolveDeployment({ stage: 'staging', accounts, alarmEmail: undefined, signedInAccount: STAGING });
    expect(d).toEqual({ stage: STAGES.staging, account: STAGING });
  });

  test('needs a stage, and only prod or staging', () => {
    for (const stage of [undefined, '', 'production', 'dev']) {
      expect(() => resolveDeployment({ stage, accounts, alarmEmail, signedInAccount: PROD })).toThrow(/-c stage=/);
    }
  });

  test('needs a 12-digit account id for the chosen stage', () => {
    for (const bad of [undefined, {}, { prod: STAGING }, { staging: '12345' }, { staging: Number(STAGING) }]) {
      expect(() => resolveDeployment({ stage: 'staging', accounts: bad, alarmEmail, signedInAccount: undefined })).toThrow(
        /accounts/,
      );
    }
  });

  test('refuses when the CLI is signed in to another account, without printing either id', () => {
    const deploy = () => resolveDeployment({ stage: 'prod', accounts, alarmEmail, signedInAccount: STAGING });
    expect(deploy).toThrow(/different account than accounts\.prod/);
    expect(deploy).toThrow(/--profile activity-stats-prod/);
    try {
      deploy();
    } catch (e) {
      expect(String(e)).not.toContain(PROD);
      expect(String(e)).not.toContain(STAGING);
    }
  });

  test('allows no signed-in account, for a synth without credentials', () => {
    expect(resolveDeployment({ stage: 'staging', accounts, alarmEmail, signedInAccount: undefined }).account).toBe(STAGING);
  });

  test('prod needs a valid alarm email, without printing it', () => {
    for (const bad of [undefined, '', 'not-an-email']) {
      expect(() => resolveDeployment({ stage: 'prod', accounts, alarmEmail: bad, signedInAccount: PROD })).toThrow(
        /alarm email for prod/,
      );
    }
  });
});

describe('STAGES', () => {
  test('prod keeps its data and alerts; staging keeps neither', () => {
    expect(STAGES.prod).toMatchObject({ keepData: true, alerts: true, stackId: 'ActivityStats' });
    expect(STAGES.staging).toMatchObject({ keepData: false, alerts: false, stackId: 'ActivityStats-Staging' });
  });

  test('each stage returns to its own app and signs in on its own domain', () => {
    expect(STAGES.prod.signInCallback).toBe('com.danielbrog.activitystats://auth/callback');
    expect(STAGES.staging.signInCallback).toBe('com.danielbrog.activitystats.staging://auth/callback');
    expect(STAGES.prod.signInDomainPrefix).not.toBe(STAGES.staging.signInDomainPrefix);
    const prefixes = Object.values(STAGES).flatMap((s) => [s.signInDomainPrefix, s.adminSignInDomainPrefix]);
    expect(new Set(prefixes).size).toBe(prefixes.length);
  });
});
