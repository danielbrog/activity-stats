/**
 * The two copies of the backend, each in its own AWS account (see backend/README.md):
 * - prod: what riders use. Data is protected and kept, and alarms and a budget email.
 * - staging: for trying changes first. Everything can be deleted, and nothing emails.
 */
export type StageName = 'prod' | 'staging';

export interface Stage {
  readonly name: StageName;
  /** The CloudFormation stack name. */
  readonly stackId: string;
  /**
   * Cognito's hosted sign-in page lives at <prefix>.auth.<region>.amazoncognito.com. The prefix
   * must be unique across all of AWS, and riders see it in the address bar.
   */
  readonly signInDomainPrefix: string;
  /** The same for the admin pool's sign-in page, used only by the admin site. */
  readonly adminSignInDomainPrefix: string;
  /** Where the sign-in page sends the user back to: the app's own link scheme (its applicationId). */
  readonly signInCallback: string;
  readonly signOutCallback: string;
  /**
   * Accounts, rides, segments and track files: deletion protection, point-in-time backups, and
   * kept if the stack is deleted. Off in staging, so `cdk destroy` removes everything.
   */
  readonly keepData: boolean;
  /** Error alarms and the monthly budget, emailed through one SNS topic. */
  readonly alerts: boolean;
}

/** The app's applicationId; each stage's app adds its own suffix (none for prod). */
const APP_ID = 'com.danielbrog.activitystats';

interface StageOptions {
  readonly signInDomainPrefix: string;
  readonly adminSignInDomainPrefix: string;
  /** The app's applicationId in this stage: the sign-in page returns to its link scheme. */
  readonly appId: string;
  readonly keepData: boolean;
  readonly alerts: boolean;
}

const stage = (
  name: StageName,
  stackId: string,
  { signInDomainPrefix, adminSignInDomainPrefix, appId, keepData, alerts }: StageOptions,
): Stage => ({
  name,
  stackId,
  signInDomainPrefix,
  adminSignInDomainPrefix,
  signInCallback: `${appId}://auth/callback`,
  signOutCallback: `${appId}://auth/signout`,
  keepData,
  alerts,
});

export const STAGES: Record<StageName, Stage> = {
  prod: stage('prod', 'ActivityStats', {
    signInDomainPrefix: 'activity-stats-login',
    adminSignInDomainPrefix: 'activity-stats-admin',
    appId: APP_ID,
    keepData: true,
    alerts: true,
  }),
  staging: stage('staging', 'ActivityStats-Staging', {
    signInDomainPrefix: 'activity-stats-login-staging',
    adminSignInDomainPrefix: 'activity-stats-admin-staging',
    appId: `${APP_ID}.staging`,
    keepData: false,
    alerts: false,
  }),
};

/** What `cdk` needs to deploy one stage, worked out from its context settings. */
export interface Deployment {
  readonly stage: Stage;
  /** The account this stage lives in; CDK refuses to deploy with credentials for any other. */
  readonly account: string;
  /** Only for stages with alerts. */
  readonly alarmEmail?: string;
}

export interface DeploymentInput {
  /** `-c stage=...` */
  readonly stage: unknown;
  /** `accounts` in cdk.context.json: `{ "prod": "<12 digits>", "staging": "<12 digits>" }`. */
  readonly accounts: unknown;
  /** `alarmEmail` in cdk.context.json, or `-c alarmEmail=...`. */
  readonly alarmEmail: unknown;
  /** The account the CLI is signed in to (CDK_DEFAULT_ACCOUNT), if any. */
  readonly signedInAccount: string | undefined;
}

/**
 * Checks the settings and picks the stage. Throws with a message saying what to fix. Messages
 * never print account ids or the email address, so they're safe to paste anywhere.
 */
export function resolveDeployment(input: DeploymentInput): Deployment {
  const { stage: name, accounts, alarmEmail, signedInAccount } = input;
  if (name !== 'prod' && name !== 'staging') {
    throw new Error('Choose a stage: add -c stage=staging or -c stage=prod');
  }
  const stage = STAGES[name];

  const account = (accounts as Record<string, unknown> | undefined)?.[name];
  if (typeof account !== 'string' || !/^\d{12}$/.test(account)) {
    throw new Error(
      `Set the ${name} account id first: put {"accounts": {"prod": "<12 digits>", "staging": "<12 digits>"}} ` +
        'in backend/cdk.context.json',
    );
  }
  // CDK would refuse too, but only once it reaches AWS, and with a less helpful message.
  if (signedInAccount !== undefined && signedInAccount !== account) {
    throw new Error(
      `The AWS CLI is signed in to a different account than accounts.${name}. ` +
        `Use --profile activity-stats-${name} (after aws sso login), or fix cdk.context.json.`,
    );
  }

  if (!stage.alerts) return { stage, account };
  if (typeof alarmEmail !== 'string' || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(alarmEmail)) {
    throw new Error(
      `Set the alarm email for ${name} first: put {"alarmEmail": "you@example.com"} in backend/cdk.context.json, ` +
        'or pass -c alarmEmail=you@example.com',
    );
  }
  return { stage, account, alarmEmail };
}
