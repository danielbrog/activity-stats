#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ActivityStatsStack } from '../lib/activity-stats-stack';
import { resolveDeployment } from '../lib/stage';

/**
 * Where the backend lives. Fixed here rather than taken from the CLI's default region, so a
 * deploy from a terminal set to another region can't create a second copy of everything.
 */
export const REGION = 'us-east-2';

// One stack holds the whole backend, once per stage (prod or staging), each in its own AWS
// account. The account ids and the alarm email come from cdk.context.json (git-ignored, on
// this PC only), so nothing account-specific is kept in the repo.
const app = new cdk.App();
const { stage, account, alarmEmail } = resolveDeployment({
  stage: app.node.tryGetContext('stage'),
  accounts: app.node.tryGetContext('accounts'),
  alarmEmail: app.node.tryGetContext('alarmEmail'),
  signedInAccount: process.env.CDK_DEFAULT_ACCOUNT,
});

new ActivityStatsStack(app, stage.stackId, {
  stage,
  alarmEmail,
  // A fixed account: CDK refuses to deploy if the CLI is signed in to any other.
  env: { account, region: REGION },
  description: `Activity Stats (${stage.name}): sign-in, ride summaries, segments, track files, the sync API and the admin site`,
});
