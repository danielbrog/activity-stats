import * as path from 'path';
import { CfnOutput, Duration, RemovalPolicy, Stack, StackProps } from 'aws-cdk-lib';
import * as apigw from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpUserPoolAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as budgets from 'aws-cdk-lib/aws-budgets';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import { SnsAction } from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Architecture, Runtime } from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sns from 'aws-cdk-lib/aws-sns';
import { EmailSubscription } from 'aws-cdk-lib/aws-sns-subscriptions';
import { Construct } from 'constructs';
import { AdminSite } from './admin-site';
import { Stage } from './stage';

/** The index the sync pull reads: a user's rides ordered by when the server last saved them. */
export const SYNCED_AT_INDEX = 'bySyncedAt';

/** The sparse index of segments waiting for an admin to review them (see docs/database/segments.md). */
export const REVIEW_QUEUE_INDEX = 'reviewQueue';

/** Monthly spend, in US dollars, above which the budget alert emails. */
export const MONTHLY_BUDGET_USD = 5;

export interface ActivityStatsStackProps extends StackProps {
  /** Which copy of the backend this is (lib/stage.ts). */
  readonly stage: Stage;
  /**
   * Where alarm and budget emails go; required when the stage has alerts. Passed in at deploy
   * time (see bin/app.ts) rather than written in the code, so the address never lands in git.
   */
  readonly alarmEmail?: string;
}

/**
 * The whole Activity Stats backend:
 * - Cognito: rider accounts, with email and password on Cognito's hosted sign-in page, and a
 *   separate pool of admin accounts (no sign-up, TOTP required) for the admin site.
 * - DynamoDB: one item per ride summary, keyed on userId and activityId.
 * - S3: one private, gzipped track file per ride, reached only through short-lived links.
 * - An HTTP API whose every route needs a valid Cognito token, in front of the Lambdas.
 * - The admin-only website for segment review: static files on CloudFront (lib/admin-site.ts).
 *
 * - Alarms and a monthly budget that email when something breaks or costs climb (prod only).
 *
 * Everything bills per request. In prod, accounts, rides and track files are kept if the stack
 * is ever deleted (RemovalPolicy.RETAIN), so a mistaken `cdk destroy` can't lose them. In
 * staging, deleting the stack deletes everything.
 */
export class ActivityStatsStack extends Stack {
  constructor(scope: Construct, id: string, props: ActivityStatsStackProps) {
    super(scope, id, props);
    const { stage } = props;
    // Kept data: protected from deletion, backed up, and left behind if the stack is deleted.
    const keep = stage.keepData;
    const removalPolicy = keep ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY;

    // --- Accounts ---
    // 'UsersV2': the original pool ('Users') was deleted outside CDK, and a new id is what
    // makes CloudFormation create a fresh one. Never rename it or move it into another
    // construct: either changes its logical id and makes yet another pool, with new accounts
    // and user ids.
    const userPool = new cognito.UserPool(this, 'UsersV2', {
      userPoolName: 'activity-stats-users',
      selfSignUpEnabled: true,
      signInAliases: { email: true },
      autoVerify: { email: true },
      standardAttributes: { email: { required: true, mutable: true } },
      passwordPolicy: { minLength: 8, requireLowercase: true, requireDigits: true, requireUppercase: false, requireSymbols: false },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      featurePlan: cognito.FeaturePlan.LITE,
      deletionProtection: keep,
      removalPolicy,
    });

    // Cognito's hosted sign-in page. The prefix must be unique across AWS, and riders see it in
    // the address bar, so it names the app rather than the AWS account.
    const domain = userPool.addDomain('SignInDomain', {
      cognitoDomain: { domainPrefix: stage.signInDomainPrefix },
    });

    // The Android app: a public client (no secret, since an app can't keep one), signing in
    // with the authorization code flow and PKCE.
    const appClient = userPool.addClient('AndroidApp', {
      generateSecret: false,
      authFlows: { userSrp: true },
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL, cognito.OAuthScope.PROFILE],
        callbackUrls: [stage.signInCallback],
        logoutUrls: [stage.signOutCallback],
      },
      supportedIdentityProviders: [cognito.UserPoolClientIdentityProvider.COGNITO],
      preventUserExistenceErrors: true,
      enableTokenRevocation: true,
      accessTokenValidity: Duration.hours(1),
      idTokenValidity: Duration.hours(1),
      refreshTokenValidity: Duration.days(30),
    });

    // --- Ride summaries ---
    const table = new dynamodb.Table(this, 'Activities', {
      partitionKey: { name: 'userId', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'activityId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: keep },
      deletionProtection: keep,
      removalPolicy,
    });
    // syncedAt is stamped by the server on every save, so "changed since" never depends on
    // a phone's clock. updatedAt (set on the phone) still decides which copy is newer.
    table.addGlobalSecondaryIndex({
      indexName: SYNCED_AT_INDEX,
      partitionKey: { name: 'userId', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'syncedAt', type: dynamodb.AttributeType.NUMBER },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // --- Segments (docs/database/segments.md) ---
    // On-demand, and backed up and kept like Activities in prod. Only the segment Lambdas below
    // use Segments; only AdminReviews writes VerifiedSegments and PublicSegmentTiles (on approve),
    // and no rider-facing Lambda may write them.
    const keptTable = (id: string, partitionKey: dynamodb.Attribute, sortKey?: dynamodb.Attribute) =>
      new dynamodb.Table(this, id, {
        partitionKey,
        sortKey,
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
        pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: keep },
        deletionProtection: keep,
        removalPolicy,
      });
    const str = (name: string) => ({ name, type: dynamodb.AttributeType.STRING });
    const num = (name: string) => ({ name, type: dynamodb.AttributeType.NUMBER });

    // Personal segments and their reviews: SEG#<id> (the rider's) and SEG#<id>#REVIEW (the server's).
    const segments = keptTable('Segments', str('userId'), str('sk'));
    segments.addGlobalSecondaryIndex({
      indexName: SYNCED_AT_INDEX,
      partitionKey: str('userId'),
      sortKey: num('syncedAt'),
      projectionType: dynamodb.ProjectionType.ALL,
    });
    // Sparse: only review items waiting for a decision carry `queue`.
    segments.addGlobalSecondaryIndex({
      indexName: REVIEW_QUEUE_INDEX,
      partitionKey: str('queue'),
      sortKey: num('submittedAt'),
      projectionType: dynamodb.ProjectionType.ALL,
    });
    // Server-owned copies made on approval, and the search index phones read by map tile.
    // Only AdminReviews may write them (put only, on approve); rider-facing Lambdas only ever
    // get read access to the tiles.
    const verifiedSegments = keptTable('VerifiedSegments', str('segmentId'));
    const publicTiles = keptTable('PublicSegmentTiles', str('tile'), str('segmentId'));

    // --- Usage counts ---
    // How much each account used in a period: new rides per week (RIDES#2026-W48, holding the
    // ride ids), and track downloads and edits per day (DOWNLOADS#2026-11-26 and
    // EDITS#2026-11-26, each a number). Only counts, so
    // it isn't backed up or kept, and each row deletes itself two weeks after its period ends
    // (expiresAt, in seconds).
    const usage = new dynamodb.Table(this, 'Usage', {
      partitionKey: str('userId'),
      sortKey: str('period'),
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'expiresAt',
      removalPolicy: RemovalPolicy.DESTROY,
    });

    // --- Track files ---
    const tracks = new s3.Bucket(this, 'Tracks', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      lifecycleRules: [{ abortIncompleteMultipartUploadAfter: Duration.days(1) }],
      removalPolicy,
      // A bucket must be empty to be deleted. In staging, CDK adds a small function that
      // empties it when the stack is deleted.
      autoDeleteObjects: !keep,
    });

    // --- Functions ---
    const environment = {
      TABLE_NAME: table.tableName,
      BUCKET_NAME: tracks.bucketName,
      // Error stack traces point at the TypeScript source, not the minified bundle.
      NODE_OPTIONS: '--enable-source-maps',
    };
    const createLambda = (name: string, file: string, description: string, extraEnvironment: Record<string, string> = {}) =>
      new NodejsFunction(this, name, {
        entry: path.join(__dirname, '..', 'lambda', file),
        handler: 'handler',
        description,
        runtime: Runtime.NODEJS_22_X,
        architecture: Architecture.ARM_64,
        memorySize: 256,
        timeout: Duration.seconds(10),
        environment: { ...environment, ...extraEnvironment },
        // Bundle the AWS SDK too, so the code runs against the exact versions it was tested with.
        bundling: { minify: true, sourceMap: true, target: 'node22', externalModules: [] },
        logGroup: new logs.LogGroup(this, `${name}Logs`, {
          retention: logs.RetentionDays.ONE_MONTH,
          removalPolicy: RemovalPolicy.DESTROY,
        }),
      });

    const usageEnvironment = { USAGE_TABLE_NAME: usage.tableName };
    const putActivity = createLambda('PutActivity', 'put-activity.ts', 'Saves a ride summary if it is newer than the stored one', usageEnvironment);
    const listActivities = createLambda('ListActivities', 'list-activities.ts', 'Lists rides saved since a given server time');
    const putTrack = createLambda('PutTrack', 'put-track.ts', 'Checks an uploaded track file and stores a clean copy', usageEnvironment);
    const getTrack = createLambda('GetTrack', 'get-track.ts', 'Returns a track file, counting it towards the daily download limit', usageEnvironment);
    const segmentEnvironment = { SEGMENTS_TABLE_NAME: segments.tableName };
    const putSegment = createLambda('PutSegment', 'put-segment.ts', 'Saves a personal segment if it is newer than the stored one', {
      ...segmentEnvironment,
      ...usageEnvironment,
    });
    const listSegments = createLambda('ListSegments', 'list-segments.ts', 'Lists personal segments and reviews saved since a given server time', segmentEnvironment);
    const reviewSegment = createLambda('ReviewSegment', 'review-segment.ts', 'Submits a personal segment for review, or withdraws it', {
      ...segmentEnvironment,
      ...usageEnvironment,
    });
    const adminReviews = createLambda('AdminReviews', 'admin-reviews.ts', 'Admin only: lists, approves and rejects segments waiting for review', {
      ...segmentEnvironment,
      VERIFIED_SEGMENTS_TABLE_NAME: verifiedSegments.tableName,
      PUBLIC_TILES_TABLE_NAME: publicTiles.tableName,
    });

    // Each function gets only what it needs. Which user's data it touches is checked in code,
    // from the verified token.
    table.grantReadWriteData(putActivity);
    table.grantReadData(listActivities);
    tracks.grantPut(putTrack, 'tracks/*');
    tracks.grantRead(getTrack, 'tracks/*');
    // Counting is one conditional update; no function may read or delete counts.
    usage.grant(putTrack, 'dynamodb:UpdateItem');
    usage.grant(putActivity, 'dynamodb:UpdateItem');
    usage.grant(getTrack, 'dynamodb:UpdateItem');
    usage.grant(putSegment, 'dynamodb:UpdateItem');
    usage.grant(reviewSegment, 'dynamodb:UpdateItem');
    // Narrower than grantReadWriteData / grantReadData: Segments also holds server-owned
    // review items, so these may only write a segment item and list by the rider's own index.
    segments.grant(putSegment, 'dynamodb:PutItem', 'dynamodb:GetItem');
    // Submit and withdraw: check the segment item, update the review item. Which item each may
    // touch is checked in code; nothing here reaches VerifiedSegments or PublicSegmentTiles.
    segments.grant(reviewSegment, 'dynamodb:UpdateItem', 'dynamodb:ConditionCheckItem');
    listSegments.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:Query'],
        resources: [`${segments.tableArn}/index/${SYNCED_AT_INDEX}`],
      }),
    );
    // The review queue, read-only: list waiting reviews across riders, then read each segment.
    adminReviews.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:Query'],
        resources: [`${segments.tableArn}/index/${REVIEW_QUEUE_INDEX}`],
      }),
    );
    adminReviews.addToRolePolicy(new iam.PolicyStatement({ actions: ['dynamodb:GetItem'], resources: [segments.tableArn] }));
    // Approve and reject: update the review item, check the segment item (which one is checked in
    // code), and put the verified row and its tile rows. Exact ARNs, not grant(), which would add
    // the tables' indexes. A transaction needs no action of its own: each part is checked as its
    // own action.
    adminReviews.addToRolePolicy(
      new iam.PolicyStatement({ actions: ['dynamodb:UpdateItem', 'dynamodb:ConditionCheckItem'], resources: [segments.tableArn] }),
    );
    adminReviews.addToRolePolicy(
      new iam.PolicyStatement({ actions: ['dynamodb:PutItem'], resources: [verifiedSegments.tableArn, publicTiles.tableArn] }),
    );

    // --- API ---
    const authorizer = new HttpUserPoolAuthorizer('CognitoAuthorizer', userPool, {
      userPoolClients: [appClient],
    });
    // Keep its default execute-api address enabled: the app uses it, and so does the admin
    // site's CloudFront for /admin/* (lib/admin-site.ts).
    const api = new apigw.HttpApi(this, 'Api', {
      description: 'Activity Stats sync API',
      defaultAuthorizer: authorizer,
    });
    const addRoute = (routePath: string, method: apigw.HttpMethod, handler: NodejsFunction, routeAuthorizer: apigw.IHttpRouteAuthorizer) =>
      api.addRoutes({
        path: routePath,
        methods: [method],
        integration: new HttpLambdaIntegration(`${handler.node.id}Integration`, handler),
        authorizer: routeAuthorizer,
      });
    // Rider routes. Admin paths must go through adminRoute() below: on this authorizer any rider
    // (and anyone can sign up) would get in.
    const route = (routePath: string, method: apigw.HttpMethod, handler: NodejsFunction) => {
      if (routePath.startsWith('/admin')) throw new Error(`${routePath} is an admin path: use adminRoute()`);
      addRoute(routePath, method, handler, authorizer);
    };
    route('/activities/{id}', apigw.HttpMethod.PUT, putActivity);
    route('/activities', apigw.HttpMethod.GET, listActivities);
    // Uploads go through the API, not straight to S3, so every file is checked before it is stored.
    route('/activities/{id}/track', apigw.HttpMethod.PUT, putTrack);
    // Downloads too, so each one can be counted (a presigned S3 link could be fetched any number of times).
    route('/activities/{id}/track', apigw.HttpMethod.GET, getTrack);
    route('/segments/{id}', apigw.HttpMethod.PUT, putSegment);
    route('/segments', apigw.HttpMethod.GET, listSegments);
    route('/segments/{id}/submit', apigw.HttpMethod.POST, reviewSegment);
    route('/segments/{id}/withdraw', apigw.HttpMethod.POST, reviewSegment);

    // A ceiling on requests, so a bug in the app can't run up a bill.
    const apiStage = api.defaultStage!.node.defaultChild as apigw.CfnStage;
    apiStage.defaultRouteSettings = { throttlingRateLimit: 20, throttlingBurstLimit: 40 };

    // --- Admin accounts ---
    // A pool of its own, so a rider account can never sign in on the admin site: every account
    // in it is an admin, created by hand (see README). No sign-up, and a TOTP code on every
    // sign-in (only TOTP: SMS costs money). Never rename it or move it into another construct:
    // either changes its logical id and makes a new, empty pool.
    const adminPool = new cognito.UserPool(this, 'AdminUsers', {
      userPoolName: 'activity-stats-admins',
      selfSignUpEnabled: false,
      signInAliases: { email: true },
      standardAttributes: { email: { required: true, mutable: true } },
      mfa: cognito.Mfa.REQUIRED,
      mfaSecondFactor: { sms: false, otp: true },
      passwordPolicy: {
        minLength: 12,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: true,
        // The invite's temporary password: sign in soon after creating the account.
        tempPasswordValidity: Duration.days(1),
      },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      featurePlan: cognito.FeaturePlan.LITE,
      deletionProtection: keep,
      removalPolicy,
    });
    const adminDomain = adminPool.addDomain('SignInDomain', {
      cognitoDomain: { domainPrefix: stage.adminSignInDomainPrefix },
    });

    // --- Admin site ---
    const adminSite = new AdminSite(this, 'AdminSite', {
      userPool: adminPool,
      signInUrl: adminDomain.baseUrl(),
      apiDomainName: `${api.apiId}.execute-api.${this.region}.${this.urlSuffix}`,
    });

    // --- Admin routes ---
    // Their own authorizer: only tokens the admin pool issued to the AdminWeb client. A rider
    // token fails here before any Lambda runs, and an admin token fails on the rider routes.
    // The Lambdas don't check again; adminRoute() is the only way to add an /admin path.
    const adminAuthorizer = new HttpUserPoolAuthorizer('AdminAuthorizer', adminPool, {
      userPoolClients: [adminSite.client],
    });
    const adminRoute = (routePath: string, method: apigw.HttpMethod, handler: NodejsFunction) => {
      if (!routePath.startsWith('/admin/')) throw new Error(`${routePath} is not an admin path`);
      addRoute(routePath, method, handler, adminAuthorizer);
    };
    adminRoute('/admin/reviews', apigw.HttpMethod.GET, adminReviews);
    adminRoute('/admin/reviews/{userId}/{id}/approve', apigw.HttpMethod.POST, adminReviews);
    adminRoute('/admin/reviews/{userId}/{id}/reject', apigw.HttpMethod.POST, adminReviews);

    // --- Alerts (only stages with alerts: prod) ---
    if (stage.alerts) {
      if (!props.alarmEmail) throw new Error(`The ${stage.name} stage emails alerts, so it needs an alarm email`);
      this.addAlerts(props.alarmEmail, api, [
        [putActivity, 'Saving a ride summary failed'],
        [listActivities, 'Listing changed rides failed'],
        [putTrack, 'Saving a track file failed'],
        [getTrack, 'Returning a track file failed'],
        [putSegment, 'Saving a segment failed'],
        [listSegments, 'Listing changed segments failed'],
        [reviewSegment, 'Submitting or withdrawing a segment failed'],
        [adminReviews, 'Listing, approving or rejecting a review failed'],
      ]);
    }

    // --- What the app needs to know (none of it is secret) ---
    new CfnOutput(this, 'ApiUrl', { value: api.apiEndpoint });
    new CfnOutput(this, 'UserPoolId', { value: userPool.userPoolId });
    new CfnOutput(this, 'AppClientId', { value: appClient.userPoolClientId });
    new CfnOutput(this, 'SignInUrl', { value: domain.baseUrl() });
    new CfnOutput(this, 'Region', { value: this.region });
    new CfnOutput(this, 'AdminSiteUrl', { value: adminSite.url });
    new CfnOutput(this, 'AdminUserPoolId', { value: adminPool.userPoolId });
  }

  /**
   * Error alarms for each function and the API, and a monthly budget, all emailing through one
   * topic. [functions] pairs each function with what its alarm says went wrong.
   */
  private addAlerts(alarmEmail: string, api: apigw.HttpApi, functions: [NodejsFunction, string][]) {
    // One email channel for both alarms and the budget. AWS emails a confirmation link first.
    const alerts = new sns.Topic(this, 'Alarms', {
      topicName: 'ActivityStatsAlarms',
      displayName: 'Activity Stats alerts',
    });
    alerts.addSubscription(new EmailSubscription(alarmEmail));
    // A topic policy replaces SNS's default one, so every service that publishes here needs
    // its own statement: CloudWatch for this stack's alarms, and Budgets for the budget.
    alerts.addToResourcePolicy(
      new iam.PolicyStatement({
        principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
        actions: ['sns:Publish'],
        resources: [alerts.topicArn],
        conditions: {
          StringEquals: { 'aws:SourceAccount': this.account },
          ArnLike: { 'aws:SourceArn': `arn:${this.partition}:cloudwatch:${this.region}:${this.account}:alarm:ActivityStats-*` },
        },
      }),
    );
    alerts.addToResourcePolicy(
      new iam.PolicyStatement({
        principals: [new iam.ServicePrincipal('budgets.amazonaws.com')],
        actions: ['sns:Publish'],
        resources: [alerts.topicArn],
        conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
      }),
    );
    const notify = new SnsAction(alerts);

    // Built-in metrics only, so these stay within CloudWatch's free alarms. No traffic counts
    // as fine, and an email also goes out when an alarm clears.
    const alarm = (name: string, metric: cloudwatch.IMetric, threshold: number, description: string) => {
      const a = new cloudwatch.Alarm(this, name, {
        alarmName: `ActivityStats-${name}`,
        alarmDescription: description,
        metric,
        threshold,
        evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      });
      a.addAlarmAction(notify);
      a.addOkAction(notify);
    };
    const fiveMinutes = { period: Duration.minutes(5), statistic: cloudwatch.Stats.SUM };
    for (const [handler, description] of functions) {
      alarm(`${handler.node.id}Errors`, handler.metricErrors(fiveMinutes), 1, `${description} at least once in 5 minutes`);
    }
    alarm('ApiServerErrors', api.metricServerError(fiveMinutes), 5, 'The API returned 5 or more server errors in 5 minutes');

    // A whole-account monthly budget: one email when actual spend passes the limit, one when
    // AWS forecasts the month will.
    const overBudget = (notificationType: 'ACTUAL' | 'FORECASTED') => ({
      notification: { notificationType, comparisonOperator: 'GREATER_THAN', threshold: 100, thresholdType: 'PERCENTAGE' },
      subscribers: [{ subscriptionType: 'SNS', address: alerts.topicArn }],
    });
    const budget = new budgets.CfnBudget(this, 'MonthlyBudget', {
      budget: {
        budgetName: 'ActivityStats-monthly',
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        budgetLimit: { amount: MONTHLY_BUDGET_USD, unit: 'USD' },
      },
      notificationsWithSubscribers: [overBudget('ACTUAL'), overBudget('FORECASTED')],
    });
    // The topic must allow Budgets to publish before the budget is created.
    budget.node.addDependency(alerts);
  }
}
