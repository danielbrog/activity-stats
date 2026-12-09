import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { ActivityStatsStack } from '../lib/activity-stats-stack';
import { STAGES } from '../lib/stage';

// Skip bundling the Lambda code: these tests check the stack's settings, not the code.
const app = new App({ context: { 'aws:cdk:bundling-stacks': [] } });
const ALARM_EMAIL = 'alerts@example.com';
const stack = new ActivityStatsStack(app, 'Test', {
  stage: STAGES.prod,
  alarmEmail: ALARM_EMAIL,
  env: { account: '123456789012', region: 'us-east-2' },
});
const template = Template.fromStack(stack);

describe('ActivityStatsStack (prod)', () => {
  test('the track bucket is private, encrypted and HTTPS-only, and kept on delete', () => {
    template.hasResource('AWS::S3::Bucket', {
      DeletionPolicy: 'Retain',
      Properties: {
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
        BucketEncryption: Match.objectLike({
          ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }],
        }),
      },
    });
    template.hasResourceProperties('AWS::S3::BucketPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({ Effect: 'Deny', Condition: { Bool: { 'aws:SecureTransport': 'false' } } }),
        ]),
      },
    });
  });

  test('the table is keyed on user then ride, pay per request, with the syncedAt index', () => {
    template.hasResource('AWS::DynamoDB::Table', {
      DeletionPolicy: 'Retain',
      Properties: {
        KeySchema: [
          { AttributeName: 'userId', KeyType: 'HASH' },
          { AttributeName: 'activityId', KeyType: 'RANGE' },
        ],
        BillingMode: 'PAY_PER_REQUEST',
        PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
        GlobalSecondaryIndexes: [
          Match.objectLike({
            IndexName: 'bySyncedAt',
            KeySchema: [
              { AttributeName: 'userId', KeyType: 'HASH' },
              { AttributeName: 'syncedAt', KeyType: 'RANGE' },
            ],
          }),
        ],
      },
    });
  });

  test('every API route needs a Cognito token', () => {
    const routes = template.findResources('AWS::ApiGatewayV2::Route');
    const keys = Object.values(routes).map((r) => r.Properties.RouteKey).sort();
    expect(keys).toEqual([
      'GET /activities',
      'GET /activities/{id}/track',
      'GET /admin/reviews',
      'GET /segments',
      'POST /admin/reviews/{userId}/{id}/approve',
      'POST /admin/reviews/{userId}/{id}/reject',
      'POST /segments/{id}/submit',
      'POST /segments/{id}/withdraw',
      'PUT /activities/{id}',
      'PUT /activities/{id}/track',
      'PUT /segments/{id}',
    ]);
    for (const route of Object.values(routes)) {
      expect(route.Properties.AuthorizationType).toBe('JWT');
      expect(route.Properties.AuthorizerId).toBeDefined();
    }
    template.resourceCountIs('AWS::ApiGatewayV2::Authorizer', 2);
  });

  test('admin routes take only admin-site tokens, every other route only app tokens', () => {
    const idOf = (type: string, prefix: string) => {
      const ids = Object.keys(template.findResources(type)).filter((id) => id.startsWith(prefix));
      expect(ids).toHaveLength(1);
      return ids[0];
    };
    const authorizers = template.findResources('AWS::ApiGatewayV2::Authorizer');
    const authorizerFor = (pool: string, client: string) => {
      const found = Object.entries(authorizers).filter(([, a]) => {
        const { Audience, Issuer } = a.Properties.JwtConfiguration;
        return JSON.stringify(Audience) === JSON.stringify([{ Ref: client }]) && JSON.stringify(Issuer).includes(JSON.stringify({ Ref: pool }));
      });
      expect(found).toHaveLength(1);
      return found[0][0];
    };
    const rider = authorizerFor(idOf('AWS::Cognito::UserPool', 'UsersV2'), idOf('AWS::Cognito::UserPoolClient', 'UsersV2AndroidApp'));
    const admin = authorizerFor(idOf('AWS::Cognito::UserPool', 'AdminUsers'), idOf('AWS::Cognito::UserPoolClient', 'AdminSiteClient'));
    for (const route of Object.values(template.findResources('AWS::ApiGatewayV2::Route'))) {
      const isAdmin = (route.Properties.RouteKey as string).split(' ')[1].startsWith('/admin');
      expect(route.Properties.AuthorizerId).toEqual({ Ref: isAdmin ? admin : rider });
    }
  });

  test('requests are throttled so a bug cannot run up a bill', () => {
    template.hasResourceProperties('AWS::ApiGatewayV2::Stage', {
      DefaultRouteSettings: { ThrottlingRateLimit: 20, ThrottlingBurstLimit: 40 },
    });
  });

  test('the app client is public, uses the code flow, and returns to the app', () => {
    template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      GenerateSecret: false,
      AllowedOAuthFlows: ['code'],
      AllowedOAuthScopes: Match.arrayWith(['openid', 'email']),
      CallbackURLs: ['com.danielbrog.activitystats://auth/callback'],
      LogoutURLs: ['com.danielbrog.activitystats://auth/signout'],
      PreventUserExistenceErrors: 'ENABLED',
    });
    template.hasResource('AWS::Cognito::UserPool', {
      DeletionPolicy: 'Retain',
      Properties: Match.objectLike({
        UserPoolName: 'activity-stats-users',
        UsernameAttributes: ['email'],
        DeletionProtection: 'ACTIVE',
      }),
    });
  });

  test('riders and admins have a pool each, with one client and one sign-in domain each', () => {
    template.resourceCountIs('AWS::Cognito::UserPool', 2);
    template.resourceCountIs('AWS::Cognito::UserPoolClient', 2);
    template.resourceCountIs('AWS::Cognito::UserPoolDomain', 2);
    template.resourceCountIs('AWS::Cognito::UserPoolGroup', 0);
    // The rider pool's only client is the app: no rider token is ever issued for the admin site.
    const [riderPool] = Object.keys(template.findResources('AWS::Cognito::UserPool')).filter((id) => id.startsWith('UsersV2'));
    const riderClients = Object.entries(template.findResources('AWS::Cognito::UserPoolClient')).filter(
      ([, c]) => JSON.stringify(c.Properties.UserPoolId) === JSON.stringify({ Ref: riderPool }),
    );
    expect(riderClients.map(([id]) => id)).toEqual([expect.stringMatching(/^UsersV2AndroidApp/)]);
    template.hasResourceProperties('AWS::Cognito::UserPool', { UserPoolName: 'activity-stats-users' });
    // Riders see the sign-in address, so it names the app, not the AWS account.
    template.hasResourceProperties('AWS::Cognito::UserPoolDomain', { Domain: 'activity-stats-login' });
  });

  test('the pool and its client keep their logical ids, so a refactor cannot make a new, empty pool', () => {
    expect(Object.keys(template.findResources('AWS::Cognito::UserPool')).sort()).toEqual([
      expect.stringMatching(/^AdminUsers[0-9A-F]{8}$/),
      expect.stringMatching(/^UsersV2[0-9A-F]{8}$/),
    ]);
    expect(Object.keys(template.findResources('AWS::Cognito::UserPoolClient')).sort()).toEqual([
      expect.stringMatching(/^AdminSiteClient[0-9A-F]{8}$/),
      expect.stringMatching(/^UsersV2AndroidApp[0-9A-F]{8}$/),
    ]);
  });

  test('the eight functions run Node 22 on ARM with short timeouts', () => {
    const functions = template.findResources('AWS::Lambda::Function', {
      Properties: { Runtime: 'nodejs22.x' },
    });
    expect(Object.keys(functions)).toHaveLength(8);
    for (const f of Object.values(functions)) {
      expect(f.Properties.Architectures).toEqual(['arm64']);
      expect(f.Properties.Timeout).toBe(10);
    }
  });

  test('alerts go by email through one topic that both CloudWatch and Budgets may publish to', () => {
    template.resourceCountIs('AWS::SNS::Topic', 1);
    template.hasResourceProperties('AWS::SNS::Subscription', { Protocol: 'email', Endpoint: ALARM_EMAIL });
    // The topic policy replaces SNS's default, so a missing statement silently drops alarms.
    template.hasResourceProperties('AWS::SNS::TopicPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: 'Allow',
            Principal: { Service: 'cloudwatch.amazonaws.com' },
            Action: 'sns:Publish',
            Condition: Match.objectLike({ StringEquals: { 'aws:SourceAccount': '123456789012' } }),
          }),
          Match.objectLike({
            Effect: 'Allow',
            Principal: { Service: 'budgets.amazonaws.com' },
            Action: 'sns:Publish',
            Condition: { StringEquals: { 'aws:SourceAccount': '123456789012' } },
          }),
        ]),
      },
    });
  });

  test('each function has an error alarm and the API a server-error alarm, all emailing', () => {
    const alarms = Object.values(template.findResources('AWS::CloudWatch::Alarm'));
    expect(alarms.map((a) => a.Properties.AlarmName).sort()).toEqual([
      'ActivityStats-AdminReviewsErrors',
      'ActivityStats-ApiServerErrors',
      'ActivityStats-GetTrackErrors',
      'ActivityStats-ListActivitiesErrors',
      'ActivityStats-ListSegmentsErrors',
      'ActivityStats-PutActivityErrors',
      'ActivityStats-PutSegmentErrors',
      'ActivityStats-PutTrackErrors',
      'ActivityStats-ReviewSegmentErrors',
    ]);
    for (const a of alarms) {
      const p = a.Properties;
      expect(p.Period).toBe(300);
      expect(p.Statistic).toBe('Sum');
      expect(p.TreatMissingData).toBe('notBreaching');
      expect(p.ComparisonOperator).toBe('GreaterThanOrEqualToThreshold');
      expect(p.AlarmActions).toHaveLength(1);
      expect(p.OKActions).toEqual(p.AlarmActions);
    }
    const byName = (name: string) => alarms.find((a) => a.Properties.AlarmName === name)!.Properties;
    expect(byName('ActivityStats-PutActivityErrors')).toMatchObject({ Namespace: 'AWS/Lambda', MetricName: 'Errors', Threshold: 1 });
    expect(byName('ActivityStats-ApiServerErrors')).toMatchObject({ Namespace: 'AWS/ApiGateway', MetricName: '5xx', Threshold: 5 });
  });

  test('a $5 monthly budget emails on actual and forecast spend', () => {
    template.hasResourceProperties('AWS::Budgets::Budget', {
      Budget: Match.objectLike({ BudgetType: 'COST', TimeUnit: 'MONTHLY', BudgetLimit: { Amount: 5, Unit: 'USD' } }),
      NotificationsWithSubscribers: [
        Match.objectLike({ Notification: Match.objectLike({ NotificationType: 'ACTUAL', Threshold: 100 }) }),
        Match.objectLike({ Notification: Match.objectLike({ NotificationType: 'FORECASTED', Threshold: 100 }) }),
      ],
    });
  });

  test('the track function can only write track files, and cannot read them or the table', () => {
    const policies = Object.values(template.findResources('AWS::IAM::Policy'));
    const uploadPolicy = policies.find((p) =>
      JSON.stringify(p.Properties.Roles).includes('PutTrack'),
    );
    expect(uploadPolicy).toBeDefined();
    const text = JSON.stringify(uploadPolicy!.Properties.PolicyDocument);
    expect(text).toContain('s3:PutObject');
    expect(text).toContain('/tracks/*');
    expect(text).not.toContain('s3:GetObject');
    // Only counting new rides: one update on the Usage table, nothing on any other table.
    const dynamo = JSON.stringify(text).match(/dynamodb:[A-Za-z]+/g) ?? [];
    expect([...new Set(dynamo)]).toEqual(['dynamodb:UpdateItem']);
    expect(text).toContain('Usage');
  });

  test('the download function can only read track files and count downloads', () => {
    const policies = Object.values(template.findResources('AWS::IAM::Policy'));
    const downloadPolicy = policies.find((p) => JSON.stringify(p.Properties.Roles).includes('GetTrack'));
    expect(downloadPolicy).toBeDefined();
    const text = JSON.stringify(downloadPolicy!.Properties.PolicyDocument);
    expect(text).toContain('s3:GetObject');
    expect(text).toContain('/tracks/*');
    expect(text).not.toContain('s3:PutObject');
    expect(text).not.toContain('s3:DeleteObject');
    const dynamo = JSON.stringify(text).match(/dynamodb:[A-Za-z]+/g) ?? [];
    expect([...new Set(dynamo)]).toEqual(['dynamodb:UpdateItem']);
    expect(text).toContain('Usage');
  });

  test('the only grant on every resource is the site deploy helper clearing CloudFront caches', () => {
    type Statement = { Action: string | string[]; Resource: unknown };
    const wildcards = Object.entries(template.findResources('AWS::IAM::Policy')).flatMap(([id, p]) =>
      (p.Properties.PolicyDocument.Statement as Statement[])
        .filter((st) => JSON.stringify(st.Resource).includes('"*"'))
        .map((st) => ({ id, actions: ([] as string[]).concat(st.Action).sort() })),
    );
    expect(wildcards).toEqual([
      { id: expect.stringMatching(/^CustomCDKBucketDeployment/), actions: ['cloudfront:CreateInvalidation', 'cloudfront:GetInvalidation'] },
    ]);
  });

  test('the Usage table counts rides per account and week and cleans itself up', () => {
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      KeySchema: [
        { AttributeName: 'userId', KeyType: 'HASH' },
        { AttributeName: 'period', KeyType: 'RANGE' },
      ],
      BillingMode: 'PAY_PER_REQUEST',
      TimeToLiveSpecification: { AttributeName: 'expiresAt', Enabled: true },
    });
    // Its logical id is pinned: renaming it would make a new, empty table and reset every count.
    const tables = Object.keys(template.findResources('AWS::DynamoDB::Table'));
    expect(tables.filter((id) => /^Usage[0-9A-F]{8}$/.test(id))).toHaveLength(1);
  });

  // --- Segments (docs/database/segments.md)

  /** The table whose keys are exactly [keys], as name → type. */
  const tableWithKeys = (keys: Record<string, 'HASH' | 'RANGE'>) =>
    Object.entries(template.findResources('AWS::DynamoDB::Table')).find(([, t]) => {
      const schema = t.Properties.KeySchema as { AttributeName: string; KeyType: string }[];
      return schema.length === Object.keys(keys).length && schema.every((k) => keys[k.AttributeName] === k.KeyType);
    });

  test('the three segment tables are keyed as designed, backed up, protected and kept on delete', () => {
    const tables = [
      tableWithKeys({ userId: 'HASH', sk: 'RANGE' }),
      tableWithKeys({ segmentId: 'HASH' }),
      tableWithKeys({ tile: 'HASH', segmentId: 'RANGE' }),
    ];
    for (const found of tables) {
      expect(found).toBeDefined();
      const [, t] = found!;
      expect(t.DeletionPolicy).toBe('Retain');
      expect(t.Properties.BillingMode).toBe('PAY_PER_REQUEST');
      expect(t.Properties.DeletionProtectionEnabled).toBe(true);
      expect(t.Properties.PointInTimeRecoverySpecification).toEqual({ PointInTimeRecoveryEnabled: true });
    }
  });

  test('Segments has the sync index and the sparse review queue index', () => {
    const [, t] = tableWithKeys({ userId: 'HASH', sk: 'RANGE' })!;
    const indexes = t.Properties.GlobalSecondaryIndexes as { IndexName: string; KeySchema: unknown }[];
    expect(indexes.map((i) => i.IndexName).sort()).toEqual(['bySyncedAt', 'reviewQueue']);
    expect(indexes.find((i) => i.IndexName === 'bySyncedAt')!.KeySchema).toEqual([
      { AttributeName: 'userId', KeyType: 'HASH' },
      { AttributeName: 'syncedAt', KeyType: 'RANGE' },
    ]);
    expect(indexes.find((i) => i.IndexName === 'reviewQueue')!.KeySchema).toEqual([
      { AttributeName: 'queue', KeyType: 'HASH' },
      { AttributeName: 'submittedAt', KeyType: 'RANGE' },
    ]);
  });

  test('only the segment functions are told the segment table, and only AdminReviews the verified ones', () => {
    const functions = Object.values(template.findResources('AWS::Lambda::Function', { Properties: { Runtime: 'nodejs22.x' } }));
    const withSegments = functions.filter((f) => 'SEGMENTS_TABLE_NAME' in (f.Properties.Environment?.Variables ?? {}));
    expect(withSegments).toHaveLength(4);
    // PutSegment and ReviewSegment also count towards the day's edits or submits.
    const withUsage = functions.filter((f) => 'USAGE_TABLE_NAME' in (f.Properties.Environment?.Variables ?? {}));
    expect(withUsage).toHaveLength(5);
    const [verifiedId] = tableWithKeys({ segmentId: 'HASH' })!;
    const [tilesId] = tableWithKeys({ tile: 'HASH', segmentId: 'RANGE' })!;
    const told = functions.filter((f) => /VERIFIED|TILES|${verifiedId}|${tilesId}/.test(JSON.stringify(f.Properties.Environment ?? {})));
    expect(told).toHaveLength(1);
    expect(told[0].Properties.Environment.Variables).toMatchObject({
      VERIFIED_SEGMENTS_TABLE_NAME: { Ref: verifiedId },
      PUBLIC_TILES_TABLE_NAME: { Ref: tilesId },
    });
    expect(told[0].Properties.Description).toMatch(/^Admin only/);
  });

  test('each function is given every setting its code reads when it starts', () => {
    // The Lambdas read these at load, and the Lambda tests set them all (test/env.ts), so only
    // this test notices a function deployed without one: it would fail on every cold start.
    const needs: Record<string, string[]> = {
      PutActivity: ['TABLE_NAME', 'USAGE_TABLE_NAME'],
      ListActivities: ['TABLE_NAME'],
      PutTrack: ['BUCKET_NAME', 'USAGE_TABLE_NAME'],
      GetTrack: ['BUCKET_NAME', 'USAGE_TABLE_NAME'],
      PutSegment: ['SEGMENTS_TABLE_NAME', 'USAGE_TABLE_NAME'],
      ListSegments: ['SEGMENTS_TABLE_NAME'],
      ReviewSegment: ['SEGMENTS_TABLE_NAME', 'USAGE_TABLE_NAME'],
      AdminReviews: ['SEGMENTS_TABLE_NAME', 'VERIFIED_SEGMENTS_TABLE_NAME', 'PUBLIC_TILES_TABLE_NAME'],
    };
    const functions = Object.entries(template.findResources('AWS::Lambda::Function', { Properties: { Runtime: 'nodejs22.x' } }));
    expect(functions).toHaveLength(Object.keys(needs).length);
    for (const [name, variables] of Object.entries(needs)) {
      const matches = functions.filter(([id]) => new RegExp(`^${name}[0-9A-F]{8}$`).test(id));
      expect(matches).toHaveLength(1);
      const environment = matches[0][1].Properties.Environment?.Variables ?? {};
      for (const variable of variables) expect(environment).toHaveProperty(variable);
    }
  });

  test('the segment routes exist and need a Cognito token', () => {
    for (const routeKey of ['PUT /segments/{id}', 'GET /segments', 'POST /segments/{id}/submit', 'POST /segments/{id}/withdraw']) {
      template.hasResourceProperties('AWS::ApiGatewayV2::Route', { RouteKey: routeKey, AuthorizationType: 'JWT' });
    }
  });

  test('the rider segment functions can use Segments only, and never write a verified segment', () => {
    const [segmentsId] = tableWithKeys({ userId: 'HASH', sk: 'RANGE' })!;
    const [verifiedId] = tableWithKeys({ segmentId: 'HASH' })!;
    const [tilesId] = tableWithKeys({ tile: 'HASH', segmentId: 'RANGE' })!;
    const policies = Object.values(template.findResources('AWS::IAM::Policy'));
    const policyOf = (fn: string) =>
      JSON.stringify(policies.find((p) => JSON.stringify(p.Properties.Roles).includes(fn))!.Properties.PolicyDocument);

    // Segments will also hold server-owned review items, so these get only what they need.
    const put = policyOf('PutSegment');
    expect(put).toContain(segmentsId);
    expect(put).toContain('dynamodb:PutItem');
    expect(put).toContain('dynamodb:GetItem');
    for (const action of ['DeleteItem', 'BatchWriteItem', 'Scan', 'Query']) {
      expect(put).not.toContain(`dynamodb:${action}`);
    }
    // Its one update is counting the save on Usage, never on Segments.
    type Statement = { Action: string | string[]; Resource: unknown };
    const statements = (JSON.parse(put).Statement as Statement[]).map((st) => ({
      actions: ([] as string[]).concat(st.Action),
      resource: JSON.stringify(st.Resource),
    }));
    const updates = statements.filter((st) => st.actions.includes('dynamodb:UpdateItem'));
    expect(updates).toHaveLength(1);
    expect(updates[0].actions).toEqual(['dynamodb:UpdateItem']);
    expect(updates[0].resource).toContain('Usage');
    expect(updates[0].resource).not.toContain(segmentsId);
    const list = policyOf('ListSegments');
    expect(list).toContain(segmentsId);
    expect(list).toContain('dynamodb:Query');
    expect(list).toContain('/index/bySyncedAt');
    for (const forbidden of ['dynamodb:PutItem', 'dynamodb:Scan', 'dynamodb:GetItem', 'reviewQueue']) {
      expect(list).not.toContain(forbidden);
    }

    // Submit and withdraw only check the segment and update the review: no put, get or delete.
    const review = policyOf('ReviewSegment');
    expect(review).toContain(segmentsId);
    expect(review).toContain('dynamodb:UpdateItem');
    expect(review).toContain('dynamodb:ConditionCheckItem');
    for (const action of ['PutItem', 'GetItem', 'DeleteItem', 'BatchWriteItem', 'Scan', 'Query']) {
      expect(review).not.toContain(`dynamodb:${action}`);
    }

    // Only AdminReviews (approve) may touch the verified tables.
    const touching = policies.filter((p) => {
      const document = JSON.stringify(p.Properties.PolicyDocument);
      return document.includes(verifiedId) || document.includes(tilesId);
    });
    expect(touching).toHaveLength(1);
    expect(JSON.stringify(touching[0].Properties.Roles)).toContain('AdminReviews');
  });

  test('AdminReviews has exactly the queue, review and filing grants, and nothing else may read the queue', () => {
    const [segmentsId] = tableWithKeys({ userId: 'HASH', sk: 'RANGE' })!;
    const [verifiedId] = tableWithKeys({ segmentId: 'HASH' })!;
    const [tilesId] = tableWithKeys({ tile: 'HASH', segmentId: 'RANGE' })!;
    const arn = (id: string) => ({ 'Fn::GetAtt': [id, 'Arn'] });
    const policies = Object.values(template.findResources('AWS::IAM::Policy'));
    const policy = policies.find((p) => JSON.stringify(p.Properties.Roles).includes('AdminReviews'))!;
    type Statement = { Action: string | string[]; Resource: unknown };
    const statements = (policy.Properties.PolicyDocument.Statement as Statement[]).map((st) => ({
      actions: ([] as string[]).concat(st.Action),
      resource: JSON.stringify(st.Resource),
    }));
    expect(statements).toEqual([
      { actions: ['dynamodb:Query'], resource: expect.stringMatching(/\/index\/reviewQueue"\]\]\}$/) },
      { actions: ['dynamodb:GetItem'], resource: JSON.stringify(arn(segmentsId)) },
      { actions: ['dynamodb:UpdateItem', 'dynamodb:ConditionCheckItem'], resource: JSON.stringify(arn(segmentsId)) },
      { actions: ['dynamodb:PutItem'], resource: JSON.stringify([arn(verifiedId), arn(tilesId)]) },
    ]);
    expect(statements[0].resource).toContain(segmentsId);
    const readers = policies.filter((p) => JSON.stringify(p.Properties.PolicyDocument).includes('reviewQueue'));
    expect(readers).toEqual([policy]);
  });
});

describe('ActivityStatsStack (staging)', () => {
  // Its own App: an App can't take new stacks after it has been synthesized.
  const staging = Template.fromStack(
    new ActivityStatsStack(new App({ context: { 'aws:cdk:bundling-stacks': [] } }), 'TestStaging', {
      stage: STAGES.staging,
      env: { account: '2'.repeat(12), region: 'us-east-2' },
    }),
  );

  test('signs in on its own domain and returns to the staging app', () => {
    staging.resourceCountIs('AWS::Cognito::UserPoolDomain', 2);
    staging.hasResourceProperties('AWS::Cognito::UserPoolDomain', { Domain: 'activity-stats-login-staging' });
    staging.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      CallbackURLs: ['com.danielbrog.activitystats.staging://auth/callback'],
      LogoutURLs: ['com.danielbrog.activitystats.staging://auth/signout'],
    });
  });

  test('the admin site signs in on the staging admin domain', () => {
    staging.resourceCountIs('AWS::Cognito::UserPoolClient', 2);
    staging.hasResourceProperties('AWS::Cognito::UserPoolDomain', { Domain: 'activity-stats-admin-staging' });
    const domainRef = {
      Ref: Object.keys(staging.findResources('AWS::Cognito::UserPoolDomain')).find((id) => id.startsWith('AdminUsers')),
    };
    const csp = JSON.stringify(Object.values(staging.findResources('AWS::CloudFront::ResponseHeadersPolicy'))[0]);
    const config = JSON.stringify(Object.values(staging.findResources('Custom::CDKBucketDeployment'))[0].Properties.SourceMarkers);
    for (const text of [csp, config]) {
      expect(text).toContain(JSON.stringify(domainRef));
      expect(text).toContain('.auth.us-east-2.amazoncognito.com');
    }
    const client = Object.entries(staging.findResources('AWS::Cognito::UserPoolClient')).find(([id]) => id.startsWith('AdminSiteClient'))!;
    expect(JSON.stringify(client[1])).not.toMatch(/localhost|127\.0\.0\.1|http:\/\//);
  });

  test('keeps the same pool logical ids as prod, so the stacks stay alike', () => {
    expect(Object.keys(staging.findResources('AWS::Cognito::UserPool')).sort()).toEqual([
      expect.stringMatching(/^AdminUsers[0-9A-F]{8}$/),
      expect.stringMatching(/^UsersV2[0-9A-F]{8}$/),
    ]);
  });

  test('sends no alerts: no topic, alarms or budget', () => {
    staging.resourceCountIs('AWS::SNS::Topic', 0);
    staging.resourceCountIs('AWS::SNS::Subscription', 0);
    staging.resourceCountIs('AWS::CloudWatch::Alarm', 0);
    staging.resourceCountIs('AWS::Budgets::Budget', 0);
  });

  test('everything is deleted with the stack: no protection, no backups, nothing kept', () => {
    const pools = Object.values(staging.findResources('AWS::Cognito::UserPool'));
    expect(pools).toHaveLength(2);
    for (const pool of pools) {
      expect(pool.DeletionPolicy).toBe('Delete');
      expect(pool.Properties.DeletionProtection).toBe('INACTIVE');
    }
    const tables = Object.values(staging.findResources('AWS::DynamoDB::Table'));
    expect(tables).toHaveLength(5);
    for (const t of tables) {
      expect(t.DeletionPolicy).toBe('Delete');
      expect(t.Properties.DeletionProtectionEnabled).not.toBe(true);
      expect(t.Properties.PointInTimeRecoverySpecification?.PointInTimeRecoveryEnabled).not.toBe(true);
    }
    const buckets = Object.values(staging.findResources('AWS::S3::Bucket'));
    expect(buckets).toHaveLength(2);
    for (const b of buckets) expect(b.DeletionPolicy).toBe('Delete');
    // A bucket must be empty to delete, so CDK's auto-delete function empties it first: the
    // track bucket and the admin site's.
    staging.resourceCountIs('Custom::S3AutoDeleteObjects', 2);
    staging.resourceCountIs('AWS::CloudFront::Distribution', 1);
  });

  test('has the same API, functions and limits as prod', () => {
    const routes = Object.values(staging.findResources('AWS::ApiGatewayV2::Route'));
    expect(routes).toHaveLength(11);
    for (const route of routes) expect(route.Properties.AuthorizationType).toBe('JWT');
    staging.resourceCountIs('AWS::ApiGatewayV2::Authorizer', 2);
    const functions = staging.findResources('AWS::Lambda::Function', { Properties: { Runtime: 'nodejs22.x' } });
    expect(Object.keys(functions)).toHaveLength(8);
    staging.hasResourceProperties('AWS::ApiGatewayV2::Stage', {
      DefaultRouteSettings: { ThrottlingRateLimit: 20, ThrottlingBurstLimit: 40 },
    });
  });
});

describe('ActivityStatsStack', () => {
  test('refuses a stage with alerts but no alarm email', () => {
    const bare = new App({ context: { 'aws:cdk:bundling-stacks': [] } });
    expect(() => new ActivityStatsStack(bare, 'NoEmail', { stage: STAGES.prod })).toThrow(/alarm email/);
  });
});
