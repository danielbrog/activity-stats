import * as fs from 'fs';
import * as path from 'path';
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import { adminSiteCsp } from '../lib/admin-site';
import { ActivityStatsStack } from '../lib/activity-stats-stack';
import { STAGES } from '../lib/stage';

const template = Template.fromStack(
  new ActivityStatsStack(new App({ context: { 'aws:cdk:bundling-stacks': [] } }), 'TestAdminSite', {
    stage: STAGES.prod,
    alarmEmail: 'alerts@example.com',
    env: { account: '1'.repeat(12), region: 'us-east-2' },
  }),
);

const findSingleResource = (type: string, idPrefix = '') => {
  const found = Object.entries(template.findResources(type)).filter(([id]) => id.startsWith(idPrefix));
  expect(found).toHaveLength(1);
  return { id: found[0][0], resource: found[0][1] };
};
// The admin pool and its sign-in domain (the rider pool has its own of each).
const adminPool = () => findSingleResource('AWS::Cognito::UserPool', 'AdminUsers');
const adminDomain = () => findSingleResource('AWS::Cognito::UserPoolDomain', 'AdminUsersSignInDomain');

describe('AdminSite', () => {
  test('the bucket is private and readable only by its own distribution, over HTTPS', () => {
    const distribution = findSingleResource('AWS::CloudFront::Distribution');
    template.resourceCountIs('AWS::CloudFront::OriginAccessControl', 1);
    const bucketPolicy = Object.values(template.findResources('AWS::S3::BucketPolicy')).find((p) =>
      JSON.stringify(p).includes('cloudfront.amazonaws.com'),
    );
    expect(bucketPolicy).toBeDefined();
    const bucketId = bucketPolicy!.Properties.Bucket.Ref;
    expect(bucketId).toMatch(/^AdminSiteFiles/);
    template.hasResourceProperties('AWS::S3::Bucket', {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
    });
    const statements = bucketPolicy!.Properties.PolicyDocument.Statement;
    expect(statements).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ Effect: 'Deny', Condition: { Bool: { 'aws:SecureTransport': 'false' } } }),
      ]),
    );
    const cloudfrontReads = statements.filter((s: { Principal?: { Service?: string } }) => s.Principal?.Service === 'cloudfront.amazonaws.com');
    expect(cloudfrontReads).toHaveLength(1);
    expect(cloudfrontReads[0].Action).toBe('s3:GetObject');
    // Pinned to this one distribution, not any CloudFront distribution in AWS.
    expect(JSON.stringify(cloudfrontReads[0].Condition)).toContain(distribution.id);
    expect(JSON.stringify(cloudfrontReads[0].Resource)).toContain(bucketId);
    expect(JSON.stringify(cloudfrontReads[0].Resource)).toContain('/*');
    // No listing: a missing file must not reveal what else is in the bucket.
    expect(JSON.stringify(statements)).not.toContain('s3:ListBucket');
    // Nothing public.
    for (const s of statements) {
      if (s.Effect === 'Allow') expect(s.Principal).not.toBe('*');
    }
  });

  test('the files origin reads through Origin Access Control, not the legacy identity', () => {
    const oac = findSingleResource('AWS::CloudFront::OriginAccessControl');
    const origins = findSingleResource('AWS::CloudFront::Distribution').resource.Properties.DistributionConfig.Origins;
    expect(origins).toHaveLength(2);
    const files = origins.filter((o: { S3OriginConfig?: unknown }) => o.S3OriginConfig);
    expect(files).toHaveLength(1);
    expect(files[0].OriginAccessControlId).toEqual({ 'Fn::GetAtt': [oac.id, 'Id'] });
    expect(files[0].S3OriginConfig.OriginAccessIdentity).toBe('');
  });

  describe('/admin/* goes to the API', () => {
    const config = () => findSingleResource('AWS::CloudFront::Distribution').resource.Properties.DistributionConfig;
    const behavior = () => {
      const behaviors = config().CacheBehaviors;
      expect(behaviors).toHaveLength(1);
      return behaviors[0];
    };

    test('on the API origin, HTTPS and TLS 1.2 only', () => {
      const b = behavior();
      expect(b.PathPattern).toBe('/admin/*');
      const origin = config().Origins.find((o: { Id: string }) => o.Id === b.TargetOriginId);
      const apiId = findSingleResource('AWS::ApiGatewayV2::Api').id;
      expect(origin.DomainName).toEqual({ 'Fn::Join': ['', [{ Ref: apiId }, '.execute-api.us-east-2.', { Ref: 'AWS::URLSuffix' }]] });
      expect(origin.CustomOriginConfig).toMatchObject({ OriginProtocolPolicy: 'https-only', OriginSSLProtocols: ['TLSv1.2'] });
      expect(origin.OriginAccessControlId).toBeUndefined();
      // That address must stay on: turning it off would make every /admin/* call through the site fail.
      expect(findSingleResource('AWS::ApiGatewayV2::Api').resource.Properties.DisableExecuteApiEndpoint).not.toBe(true);
    });

    test('refuses plain HTTP, allows POST, caches nothing, and keeps the security headers', () => {
      const b = behavior();
      expect(b.ViewerProtocolPolicy).toBe('https-only');
      // Approve and reject are POSTs; CloudFront only offers all seven methods with POST.
      expect([...b.AllowedMethods].sort()).toEqual(['DELETE', 'GET', 'HEAD', 'OPTIONS', 'PATCH', 'POST', 'PUT']);
      expect(b.CachePolicyId).toBe(cloudfront.CachePolicy.CACHING_DISABLED.cachePolicyId);
      expect(b.OriginRequestPolicyId).toEqual({ Ref: findSingleResource('AWS::CloudFront::OriginRequestPolicy').id });
      expect(b.ResponseHeadersPolicyId).toEqual(config().DefaultCacheBehavior.ResponseHeadersPolicyId);
    });

    test('passes on every header but Host (so Authorization arrives), the query string, and no cookies', () => {
      const policy = findSingleResource('AWS::CloudFront::OriginRequestPolicy').resource.Properties.OriginRequestPolicyConfig;
      expect(policy.HeadersConfig).toEqual({ HeaderBehavior: 'allExcept', Headers: ['Host'] });
      expect(policy.QueryStringsConfig).toEqual({ QueryStringBehavior: 'all' });
      expect(policy.CookiesConfig).toEqual({ CookieBehavior: 'none' });
    });

    test('API errors are never kept and served to other calls', () => {
      for (const status of [400, 405, 414, 416, 500, 501, 502, 503, 504]) {
        expect(config().CustomErrorResponses).toContainEqual({ ErrorCode: status, ErrorCachingMinTTL: 0 });
      }
    });

    test('only 403 and 404 become the error page: the admin outcome statuses reach the page untouched', () => {
      const responses = config().CustomErrorResponses as { ErrorCode: number; ResponsePagePath?: string }[];
      expect(responses.filter((r) => r.ResponsePagePath).map((r) => r.ErrorCode).sort()).toEqual([403, 404]);
      const codes = responses.map((r) => r.ErrorCode);
      for (const outcome of [401, 409, 410, 422]) expect(codes).not.toContain(outcome);
    });
  });

  test('in prod the site bucket is deleted with the stack but the track bucket is kept', () => {
    const buckets = Object.entries(template.findResources('AWS::S3::Bucket'));
    expect(buckets).toHaveLength(2);
    const policyOf = (prefix: string) => buckets.find(([id]) => id.startsWith(prefix))![1].DeletionPolicy;
    expect(policyOf('Tracks')).toBe('Retain');
    expect(policyOf('AdminSiteFiles')).toBe('Delete');
  });

  test('the distribution is the cheapest kind, without WAF, and maps 403 and 404 to our error page', () => {
    const config = findSingleResource('AWS::CloudFront::Distribution').resource.Properties.DistributionConfig;
    expect(config.PriceClass).toBe('PriceClass_100');
    // Cost guards: WAF bills per hour and per rule, and access logs fill a bucket.
    expect(config.WebACLId).toBeUndefined();
    expect(config.Logging).toBeUndefined();
    expect(config.DefaultRootObject).toBe('index.html');
    expect(config.DefaultCacheBehavior.ViewerProtocolPolicy).toBe('redirect-to-https');
    expect(config.DefaultCacheBehavior.AllowedMethods).toEqual(['GET', 'HEAD']);
    expect(config.DefaultCacheBehavior.ResponseHeadersPolicyId).toEqual({
      Ref: findSingleResource('AWS::CloudFront::ResponseHeadersPolicy').id,
    });
    for (const status of [403, 404]) {
      expect(config.CustomErrorResponses).toContainEqual({
        ErrorCode: status,
        ResponseCode: 404,
        ResponsePagePath: '/error.html',
        ErrorCachingMinTTL: 10,
      });
    }
  });

  test('every response carries the strict security headers', () => {
    template.hasResourceProperties('AWS::CloudFront::ResponseHeadersPolicy', {
      ResponseHeadersPolicyConfig: Match.objectLike({
        SecurityHeadersConfig: {
          // The value is checked exactly in the next test.
          ContentSecurityPolicy: { ContentSecurityPolicy: Match.anyValue(), Override: true },
          StrictTransportSecurity: { AccessControlMaxAgeSec: 63072000, IncludeSubdomains: true, Override: true },
          FrameOptions: { FrameOption: 'DENY', Override: true },
          ContentTypeOptions: { Override: true },
          ReferrerPolicy: { ReferrerPolicy: 'no-referrer', Override: true },
        },
        CustomHeadersConfig: {
          Items: [
            { Header: 'X-Robots-Tag', Value: 'noindex, nofollow', Override: true },
            { Header: 'Permissions-Policy', Value: 'camera=(), microphone=(), geolocation=(), payment=()', Override: true },
            { Header: 'Cross-Origin-Opener-Policy', Value: 'same-origin', Override: true },
            { Header: 'Cross-Origin-Resource-Policy', Value: 'same-origin', Override: true },
          ],
        },
      }),
    });
  });

  test('the CSP lets the page fetch only from itself and the exact Cognito sign-in host', () => {
    const csp = findSingleResource('AWS::CloudFront::ResponseHeadersPolicy').resource.Properties.ResponseHeadersPolicyConfig
      .SecurityHeadersConfig.ContentSecurityPolicy.ContentSecurityPolicy;
    const [before, after] = adminSiteCsp('@HOST@').split('@HOST@');
    expect(csp).toEqual({
      'Fn::Join': ['', [`${before}https://`, { Ref: adminDomain().id }, `.auth.us-east-2.amazoncognito.com${after}`]],
    });
    expect(before).toMatch(/connect-src 'self' $/);
    const text = adminSiteCsp('https://sign-in.example');
    expect(text).toContain("default-src 'none'");
    expect(text).toContain("frame-ancestors 'none'");
    expect(text).not.toContain('unsafe-inline');
    expect(text).not.toContain('*');
  });

  describe('admin pool', () => {
    test('nobody can sign up: accounts are created by hand', () => {
      const p = adminPool().resource.Properties;
      expect(p.AdminCreateUserConfig.AllowAdminCreateUserOnly).toBe(true);
      expect(p.UsernameAttributes).toEqual(['email']);
      expect(p.UserPoolName).toBe('activity-stats-admins');
    });

    test('every sign-in needs a TOTP code, never SMS', () => {
      const p = adminPool().resource.Properties;
      expect(p.MfaConfiguration).toBe('ON');
      expect(p.EnabledMfas).toEqual(['SOFTWARE_TOKEN_MFA']);
      expect(p.SmsConfiguration).toBeUndefined();
    });

    test('passwords are long and the invite expires in a day', () => {
      expect(adminPool().resource.Properties.Policies.PasswordPolicy).toEqual({
        MinimumLength: 12,
        RequireLowercase: true,
        RequireUppercase: true,
        RequireNumbers: true,
        RequireSymbols: true,
        TemporaryPasswordValidityDays: 1,
      });
    });

    test('in prod it is protected and kept, like the rider pool', () => {
      const pool = adminPool().resource;
      expect(pool.DeletionPolicy).toBe('Retain');
      expect(pool.Properties.DeletionProtection).toBe('ACTIVE');
      expect(adminDomain().resource.Properties.Domain).toBe('activity-stats-admin');
    });
  });

  describe('sign-in client', () => {
    const distributionDomain = { 'Fn::GetAtt': [findSingleResource('AWS::CloudFront::Distribution').id, 'DomainName'] };
    const siteUrl = { 'Fn::Join': ['', ['https://', distributionDomain, '/']] };
    const siteClient = () => {
      const clients = Object.entries(template.findResources('AWS::Cognito::UserPoolClient')).filter(([id]) =>
        id.startsWith('AdminSiteClient'),
      );
      expect(clients).toHaveLength(1);
      return { id: clients[0][0], resource: clients[0][1] };
    };
    const client = () => siteClient().resource.Properties;

    test('is public, code flow only, with no password or SRP sign-in', () => {
      const c = client();
      expect(c.ClientName).toBe('AdminWeb');
      expect(c.GenerateSecret).toBe(false);
      expect(c.AllowedOAuthFlows).toEqual(['code']);
      expect(c.AllowedOAuthScopes).toEqual(['openid', 'email']);
      expect(c.ExplicitAuthFlows).toEqual(['ALLOW_REFRESH_TOKEN_AUTH']);
      expect(c.SupportedIdentityProviders).toEqual(['COGNITO']);
      expect(c.PreventUserExistenceErrors).toBe('ENABLED');
      expect(c.EnableTokenRevocation).toBe(true);
      expect(c.UserPoolId).toEqual({ Ref: adminPool().id });
    });

    test('returns only to the site itself, over HTTPS', () => {
      const c = client();
      expect(c.CallbackURLs).toEqual([siteUrl]);
      expect(c.LogoutURLs).toEqual([siteUrl]);
      expect(JSON.stringify(c)).not.toMatch(/localhost|127\.0\.0\.1|http:\/\//);
    });

    test('tokens are short-lived: 1 hour, refresh the shortest Cognito allows', () => {
      const c = client();
      expect(c.TokenValidityUnits).toEqual({ AccessToken: 'minutes', IdToken: 'minutes', RefreshToken: 'minutes' });
      expect([c.AccessTokenValidity, c.IdTokenValidity, c.RefreshTokenValidity]).toEqual([60, 60, 60]);
    });

    test('is the only client on the admin pool', () => {
      const onAdminPool = Object.values(template.findResources('AWS::Cognito::UserPoolClient')).filter(
        (c) => JSON.stringify(c.Properties.UserPoolId) === JSON.stringify({ Ref: adminPool().id }),
      );
      expect(onAdminPool).toEqual([siteClient().resource]);
    });

    test('config.json tells the page the client, sign-in host and return address', () => {
      const markers = findSingleResource('Custom::CDKBucketDeployment').resource.Properties.SourceMarkers;
      expect(markers).toHaveLength(2);
      expect(markers[0]).toEqual({});
      const config = JSON.stringify(markers[1]);
      expect(Object.keys(markers[1])).toHaveLength(3);
      expect(config).toContain(JSON.stringify({ Ref: siteClient().id }));
      expect(config).toContain(JSON.stringify({ Ref: adminDomain().id }));
      expect(config).toContain('.auth.us-east-2.amazoncognito.com');
      expect(config).toContain(JSON.stringify(distributionDomain));
    });
  });

  test('one deployment uploads the pages, always revalidated, and clears the cache', () => {
    const deploy = findSingleResource('Custom::CDKBucketDeployment').resource.Properties;
    expect(deploy.Prune).toBe(true);
    expect(deploy.SystemMetadata).toEqual({ 'cache-control': 'no-cache' });
    expect(deploy.DistributionPaths).toEqual(['/*']);
    const url = JSON.stringify(template.findOutputs('AdminSiteUrl').AdminSiteUrl.Value);
    expect(url).toContain('https://');
    expect(url).toContain(findSingleResource('AWS::CloudFront::Distribution').id);
    expect(url).toContain('DomainName');
  });

  test('the pages load nothing inline or from elsewhere, so the CSP never blocks them', () => {
    const dir = path.join(__dirname, '..', 'admin-site', 'public');
    const pages = fs
      .readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter((f) => f.endsWith('.html'))
      .map((f) => f.replace(/\\/g, '/'));
    expect(pages).toEqual(expect.arrayContaining(['index.html', 'error.html']));
    const forbidden = [
      /<script(?![^>]*\ssrc=)[^>]*>/i, // inline script
      /<style/i,
      /\sstyle=/i,
      /\son[a-z]+=/i, // event handler attributes
      /https?:\/\//i, // anything from another site
      /javascript:/i,
      /<(iframe|form|object|embed|base)\b/i,
      /http-equiv/i,
    ];
    for (const page of pages) {
      const html = fs.readFileSync(path.join(dir, page), 'utf8');
      for (const pattern of forbidden) expect({ page, match: pattern.test(html) }).toEqual({ page, match: false });
    }
  });
});
